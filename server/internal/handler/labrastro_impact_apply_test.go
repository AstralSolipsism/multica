package handler

import (
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/engineering/followup"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func (f baselineWikiFixture) impactPlan(from, to int) impactPlan {
	f.t.Helper()
	var plan impactPlan
	f.preview(map[string]any{"page_slug": "rules", "from_revision": from, "to_revision": to}).Want(200).JSON(&plan)
	return plan
}

func (f baselineWikiFixture) apply(plan impactPlan) *testutil.Response {
	return testutil.Call(f.t, testHandler.applyImpact, f.request("member", "POST", "/baseline/impact-apply", plan, nil))
}

func TestImpactApplyRecoverReminder(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	bind := func(title string) string {
		id := dbfx.Issue(t, title, testutil.Cols{"project_id": f.project, "status": "in_progress"})
		issueBaselineTestRequest(env, "member", "POST", id, issueBaselineTestBody(env, "follows", "", env.basis)).Want(200)
		return id
	}
	first, second := bind("Review the API"), bind("Review the client")
	open := dbfx.Comment(t, first, "Main discussion")
	closed := dbfx.Comment(t, second, "Resolved discussion")
	resolveCommentHTTP(t, closed)
	dbfx.Cleanup(t, "DELETE FROM comment WHERE parent_id IN ($1,$2)", open, closed)
	dbfx.Cleanup(t, "DELETE FROM project_baseline_impact_action WHERE project_id=$1", f.project)

	plan := f.impactPlan(1, 3)
	var partial impactResult
	f.apply(plan).Want(200).JSON(&partial)
	if len(partial.Results) != 1 || partial.Results[0].Status != "applied" || partial.Results[0].IssueID != first ||
		partial.NoThread != 1 || partial.Skipped != 1 || len(partial.SkippedActions) != 1 {
		t.Fatal(partial)
	}
	missed := partial.SkippedActions[0]
	if missed.Status != "undelivered" || missed.IssueID != second || missed.Identifier == "" || missed.Key != plan.Actions[missed.Index].Key ||
		missed.Reason != "no_thread" || missed.Recovery == "" ||
		dbfx.Count(t, "SELECT count(*) FROM project_baseline_impact_action WHERE target_issue_id=$1", second) != 0 {
		t.Fatal(missed)
	}
	var reopened struct {
		impactPlan
		Recorded []impactReceipt `json:"recorded_actions"`
	}
	preview := func() {
		f.preview(map[string]any{"page_slug": "rules", "from_revision": 1, "to_revision": 3}).Want(200).JSON(&reopened)
	}
	preview()
	if len(reopened.Recorded) != 1 || reopened.Recorded[0].CommentID != partial.Results[0].CommentID ||
		len(reopened.Actions) != 1 || reopened.Actions[0].Key != missed.Key || !reopened.Actions[0].NoThread {
		t.Fatal(reopened)
	}
	req := withURLParam(newRequest("POST", "/api/comments/"+closed+"/unresolve", nil), "commentId", closed)
	testutil.Call(t, testHandler.UnresolveComment, req).Want(200)
	// The original preview hint cannot prevent delivery after the discussion reopens.
	retry := reopened.impactPlan
	responses := make(chan *testutil.Response, 2)
	for range 2 {
		go func() { responses <- f.apply(retry) }()
	}
	statuses := map[string]int{}
	for range 2 {
		var result impactResult
		(<-responses).Want(200).JSON(&result)
		if len(result.Results) != 1 || result.Results[0].IssueID != second || result.Skipped != 0 {
			t.Fatal(result)
		}
		statuses[result.Results[0].Status]++
	}
	var replay impactResult
	f.apply(plan).Want(200).JSON(&replay)
	if statuses["applied"] != 1 || statuses["replayed"] != 1 || len(replay.Results) != 2 {
		t.Fatal(replay, statuses)
	}
	for _, r := range replay.Results {
		if !r.Replayed || r.Status != "replayed" ||
			dbfx.Count(t, "SELECT count(*) FROM comment WHERE issue_id=$1 AND parent_id IS NOT NULL", r.IssueID) != 1 ||
			dbfx.Count(t, `SELECT count(*) FROM project_baseline_impact_action a JOIN comment c ON c.id=a.comment_id
				WHERE a.target_issue_id=$1 AND c.id=$2 AND c.parent_id IN ($3,$4)`, r.IssueID, r.CommentID, open, closed) != 1 {
			t.Fatal(r)
		}
	}
}

func TestImpactApplyDuplicateReminderInPlan(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	issue := dbfx.Issue(t, "Review the change", testutil.Cols{"project_id": f.project, "status": "in_progress"})
	issueBaselineTestRequest(env, "member", "POST", issue, issueBaselineTestBody(env, "follows", "", env.basis)).Want(200)
	root := dbfx.Comment(t, issue, "Main discussion")
	dbfx.Cleanup(t, "DELETE FROM comment WHERE parent_id=$1", root)
	dbfx.Cleanup(t, "DELETE FROM project_baseline_impact_action WHERE target_issue_id=$1", issue)

	plan := f.impactPlan(1, 3)
	if len(plan.Actions) != 1 || plan.Actions[0].Kind != followup.Notify {
		t.Fatal(plan)
	}
	plan.Actions = append(plan.Actions, plan.Actions[0])
	var result impactResult
	f.apply(plan).Want(200).JSON(&result)
	if len(result.Results) != 2 || result.Skipped != 0 {
		t.Fatal(result)
	}
	first, second := result.Results[0], result.Results[1]
	if first.Status != "applied" || first.Replayed || first.CommentID == "" ||
		second.Status != "replayed" || !second.Replayed || second.CommentID != first.CommentID ||
		dbfx.Count(t, "SELECT count(*) FROM comment WHERE parent_id=$1", root) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM project_baseline_impact_action WHERE target_issue_id=$1", issue) != 1 {
		t.Fatal(result)
	}
}

func TestImpactApplyConcurrentRetry(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	bind := func(status, title string) string {
		req := newRequest("POST", "/api/issues?workspace_id="+testWorkspaceID, map[string]any{"title": title, "project_id": f.project, "status": status, "description": "Keep this", "priority": "high"})
		var issue IssueResponse
		testutil.Call(t, testHandler.CreateIssue, req).Want(201).JSON(&issue)
		t.Cleanup(func() {
			deleteTestIssue(t, issue.ID)
			if dbfx.Count(t, "SELECT count(*) FROM project_baseline_impact_action WHERE target_issue_id=$1", issue.ID) != 0 {
				t.Error("orphaned action")
			}
		})
		issueBaselineTestRequest(env, "session", "POST", issue.ID, issueBaselineTestBody(env, "follows", "", env.basis)).Want(200)
		return issue.ID
	}
	queued := bind("todo", "Update the view")
	review := bind("in_review", "Check the model")
	done := bind("done", "Prior implementation")
	// A reverse changes binding would collapse into a no-op if rebound.
	// The fixture also allocates the next number without advancing the
	// workspace counter, exercising the normal whole-transaction repair.
	reverse := dbfx.Issue(t, "Reverse change", testutil.Cols{"project_id": f.project, "status": "todo"})
	issueBaselineTestRequest(env, "session", "POST", reverse, issueBaselineTestBody(env, "changes", env.target, env.basis)).Want(200)
	root := dbfx.Comment(t, review, "Review here")
	f.create("session", "Map", "map", nil, nil, "```c4\nspecification { element system }\nmodel { billing = system 'Billing' { metadata { path 'api/billing' clause 'rules#BR-1' } } }\n```")
	plan := f.impactPlan(1, 3)
	if len(plan.Actions) != 3 {
		t.Fatal(plan)
	}
	var gapIndex int
	for i, a := range plan.Actions {
		if a.Kind == followup.Create {
			gapIndex = i
		}
	}
	quiet := f.impactPlan(1, 2)
	if len(quiet.Actions) != 0 {
		t.Fatal(quiet)
	}
	quiet.Actions = plan.Actions
	var result impactResult
	f.apply(quiet).Want(200).JSON(&result)
	if len(result.Results) != 0 {
		t.Fatal(result)
	}
	// A late duplicate-title rejection must roll back both preceding actions.
	plan.Actions[gapIndex].Title = "Update the view"
	f.apply(plan).Want(409)
	if dbfx.Count(t, "SELECT count(*) FROM project_baseline_impact_action WHERE project_id=$1", f.project) != 0 ||
		dbfx.Count(t, "SELECT count(*) FROM comment WHERE parent_id=$1", root) != 0 ||
		dbfx.Count(t, "SELECT count(*) FROM issue_baseline_clause_binding WHERE issue_id=$1 AND target_clause_version_id=$2", queued, env.basis) != 1 {
		t.Fatal("partial apply after duplicate title")
	}
	plan.Actions[gapIndex].Title = "Align billing with BR-1"
	// Two clients confirm the same preview. Both must see the same durable IDs.
	responses := make(chan *testutil.Response, 2)
	for range 2 {
		go func() { responses <- f.apply(plan) }()
	}
	ids := map[string]string{}
	replayed := 0
	for range 2 {
		(<-responses).Want(200).JSON(&result)
		if len(result.Results) != 3 || result.Skipped != 0 {
			t.Fatal(result)
		}
		for _, r := range result.Results {
			if r.Replayed {
				replayed++
			}
			if old := ids[r.Kind]; old != "" && old != r.IssueID {
				t.Fatal(ids, r)
			}
			ids[r.Kind] = r.IssueID
		}
	}
	gap := ids[followup.Create]
	t.Cleanup(func() { deleteTestIssue(t, gap) })
	if replayed != 3 || ids[followup.Rebind] != queued || ids[followup.Notify] != review ||
		dbfx.Count(t, "SELECT count(*) FROM comment WHERE issue_id=$1 AND parent_id=$2 AND content='Baseline changed · rules&#35;BR&#45;1 · v1 → v3'", review, root) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM issue WHERE project_id=$1 AND title='Align billing with BR-1' AND assignee_id IS NULL AND description LIKE '%history=1&page=rules&rev=3&section=BR-1&tab=wiki%'", f.project) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM issue_baseline_clause_binding WHERE issue_id=$1 AND relation_kind='changes' AND basis_clause_version_id=$2 AND target_clause_version_id=$3", gap, env.basis, env.target) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM issue i JOIN issue_baseline_clause_binding b ON b.issue_id=i.id WHERE i.id=$1 AND i.priority='high' AND i.description LIKE 'Keep this%v1 → v3' AND b.target_clause_version_id=$2", queued, env.target) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM issue_baseline_clause_binding WHERE issue_id IN ($1,$2) AND target_clause_version_id=$3", review, done, env.basis) != 2 {
		t.Fatal(ids, result)
	}
}

func TestImpactApplyAdvisoryCheckin(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	issue := dbfx.Issue(t, "Keep this", testutil.Cols{"project_id": f.project})
	issueBaselineTestRequest(env, "session", "POST", issue, issueBaselineTestBody(env, "follows", "", env.basis)).Want(200)
	dbfx.Exec(t, `UPDATE agent_task_queue SET chat_session_id=$2, originator_user_id=$3, accountable_user_id=$3,
		context='{"project_checkin":true}' WHERE id=$1`, f.task, dbfx.ChatSession(t, f.agent), testUserID)
	req := f.request("task", "POST", "/baseline/impact-apply", f.impactPlan(1, 3), nil)
	req.Header.Set("X-Task-ID", f.task)
	req.Header.Set("X-Agent-ID", f.agent)
	if res := testutil.Call(t, testHandler.applyImpact, req).Want(403).Map(); res["code"] != "checkin_advisory_only" {
		t.Fatal(res)
	}
}

func TestImpactApplySemanticSource(t *testing.T) {
	f := newIssueBaselineTestEnv(t, false).f
	f.create("session", "Map", "map", nil, nil, "```c4\nspecification { element system }\nmodel { billing = system 'Billing' { metadata { path 'api/billing' clause 'rules#BR-1' } } }\n```")
	original := f.impactPlan(1, 3)
	if len(original.Actions) != 1 {
		t.Fatal(original)
	}
	const corrected = "## [BR-1] One\n**new**"
	f.tryWrite("session", "rules", map[string]any{"base_revision_number": 3, "content_markdown": corrected, "edit_kind_hint": "editorial"}).Want(200)
	afterCorrection := f.impactPlan(1, 4)
	f.fullWrite("session", "rules", 4, corrected+"\n\n## [BR-2] Two\nText")
	f.tryWrite("session", "rules", map[string]any{"base_revision_number": 5, "content_markdown": corrected + "\n\n## [BR-2] Two\n**Text**", "edit_kind_hint": "editorial"}).Want(200)
	afterSibling := f.impactPlan(1, 6)
	for _, plan := range []impactPlan{afterCorrection, afterSibling} {
		if len(plan.Actions) != 1 || plan.Actions[0].Key != original.Actions[0].Key {
			t.Fatalf("semantic change lost or re-keyed: %+v", plan)
		}
	}
	if len(f.impactPlan(3, 4).Actions) != 0 || len(f.impactPlan(5, 6).Actions) != 0 {
		t.Fatal("editorial comparison produced work")
	}
	dbfx.Exec(t, "UPDATE project SET archived_at=now() WHERE id=$1", f.project)
	if res := f.apply(afterSibling).Want(409).Map(); res["code"] != projectArchivedCode {
		t.Fatal(res)
	}
	dbfx.Exec(t, "UPDATE project SET archived_at=NULL WHERE id=$1", f.project)

	var result impactResult
	f.apply(afterSibling).Want(200).JSON(&result)
	if len(result.Results) != 1 || result.Results[0].Replayed {
		t.Fatal(result)
	}
	gap := result.Results[0].IssueID
	t.Cleanup(func() { deleteTestIssue(t, gap) })
	for _, plan := range []impactPlan{original, afterCorrection} {
		f.apply(plan).Want(200).JSON(&result)
		if len(result.Results) != 1 || !result.Results[0].Replayed || result.Results[0].IssueID != gap {
			t.Fatal(result)
		}
	}
}

func TestImpactApplyMilestoneScope(t *testing.T) {
	env := newClauseDraft(t)
	f := env.f
	dbfx.Cleanup(t, "DELETE FROM project_baseline_impact_action WHERE project_id=$1", f.project)
	id := dbfx.Issue(t, "Implement", testutil.Cols{"project_id": f.project})
	issueBaselineTestRequest(env, "member", "POST", id, issueBaselineTestBody(env, "follows", "", env.basis)).Want(200)
	env.milestone(id, 1)
	env.approve(map[string]any{"kind": "milestone", "milestone": "1"})
	// Approvals saved before normalization can still carry the display label.
	dbfx.Exec(t, `UPDATE project_baseline_clause_version SET applies_to_scope='{"kind":"milestone","milestone":"M1"}' WHERE id=$1`, env.target)
	f.fullWrite("admin", "rules", 4, "## [BR-1] One\nProposed\n\n## [BR-2] Two\nOther")
	plan := f.impactPlan(3, 5)
	if len(plan.Actions) != 1 || plan.Actions[0].IssueID != id {
		t.Fatal(plan)
	}
	env.milestone(id, 2)
	var result impactResult
	f.apply(plan).Want(200).JSON(&result)
	if result.Skipped != 1 || len(result.Results) != 0 || result.SkippedActions[0].Status != "inapplicable" {
		t.Fatal("applied a stale milestone selection", result)
	}
	env.milestone(id, 1)
	for _, replay := range []bool{false, true} {
		result = impactResult{}
		f.apply(plan).Want(200).JSON(&result)
		if len(result.Approvals) != 1 || result.Approvals[0].ID != env.target || len(result.Results) != 1 || result.Results[0].Replayed != replay {
			t.Fatal(result)
		}
	}
	view, _ := readContractContext(f, id, "member")
	if len(view.Preview.AssembledClauses) != 1 || view.Preview.AssembledClauses[0].TargetClauseVersionID != env.target {
		t.Fatal(result, view)
	}
	outside := func(title string) string {
		other := dbfx.Issue(t, title, testutil.Cols{"project_id": f.project})
		env.milestone(other, 2)
		env.change(other)
		return other
	}
	env.complete(env.basis, outside("Completed in M2"))
	outside("Open in M2")
	env.change(id)
	env.complete(env.target, id)
}

func TestImpactApplyReplayAfterReplacement(t *testing.T) {
	env := newClauseDraft(t)
	f := env.f
	dbfx.Cleanup(t, "DELETE FROM project_baseline_impact_action WHERE project_id=$1", f.project)
	cols := testutil.Cols{"project_id": f.project}
	a, c := dbfx.Issue(t, "First", cols), dbfx.Issue(t, "Replacement", cols)
	issueBaselineTestRequest(env, "member", "POST", a, issueBaselineTestBody(env, "follows", "", env.basis)).Want(200)
	required := func(id string) map[string]any {
		return map[string]any{"kind": "bound_issues", "issue_ids": []string{id}, "required_issue_ids": []string{id}}
	}
	// The approved draft and its replacement both inherit v4's semantics.
	semantic := env.target
	editorial := func(base int, text string) string {
		t.Helper()
		f.tryWrite("admin", "rules", map[string]any{"base_revision_number": base, "content_markdown": "## [BR-1] One\n" + text, "edit_kind_hint": "editorial"}).Want(200)
		var draft string
		dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND version_state='draft' AND semantic_version_id=$2", env.clause, semantic).Scan(&draft)
		return draft
	}
	env.target = editorial(4, "**Proposed**")
	env.approve(required(a))
	plan := f.impactPlan(3, 5)
	body := map[string]any{"clause_version_id": editorial(5, "Proposed"), "replaces_pending_version_id": env.target, "activation_rule": "on_bound_issues_done", "applies_to_scope": required(c)}
	// The replacement starts first but takes the project lock after the action.
	var first, retry, replay impactResult
	h := beforeEngineeringProjectLock(func() {
		f.apply(plan).Want(200).JSON(&first)
		f.apply(plan).Want(200).JSON(&retry)
	})
	testutil.Call(t, h.baselineClauses, f.request("admin", "POST", "/pending-versions", body, map[string]string{"clauseId": env.clause})).Want(200)
	if len(first.Approvals) != 1 || first.Approvals[0].ID != env.target || len(retry.Approvals) != 1 || retry.Approvals[0].ID != env.target {
		t.Fatal(first, retry)
	}
	f.apply(plan).Want(200).JSON(&replay)
	if len(replay.Results) != 1 || !replay.Results[0].Replayed || replay.Results[0].IssueID != a || len(replay.Approvals) != 0 {
		t.Fatal(replay)
	}
}

func TestImpactApplyScopeAndRevocation(t *testing.T) {
	env, private := newIssueBaselineTestEnv(t, false), newIssueBaselineTestEnv(t, true)
	f := env.f
	addProjectMemberRow(t, private.f.project, f.memberUser)
	bind := func(project string) string {
		id := dbfx.Issue(t, "Checking", testutil.Cols{"project_id": project, "status": "blocked"})
		issueBaselineTestRequest(env, "session", "POST", id, issueBaselineTestBody(env, "verifies", "", env.target)).Want(200)
		return id
	}
	visible, local, closed, noThread := bind(private.f.project), bind(f.project), bind(f.project), bind(private.f.project)
	bind(f.project)
	root := dbfx.Comment(t, visible, "Discuss")
	localRoot := dbfx.Comment(t, local, "Discuss locally")
	f.tryWrite("admin", "rules", map[string]any{"base_revision_number": 3, "content_markdown": "## [BR-1] One\nPending", "draft_clause_keys": []string{"BR-1"}}).Want(200)
	if got := f.impactPlan(3, 4); len(got.Actions) != 0 {
		t.Fatal(got)
	}
	var pending string
	if err := testPool.QueryRow(t.Context(), "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND version_state='draft'", env.clause).Scan(&pending); err != nil {
		t.Fatal(err)
	}
	body := map[string]any{"clause_version_id": pending, "activation_rule": "manual_decider", "applies_to_scope": map[string]any{"kind": "bound_issues", "issue_ids": []string{visible, local, closed, noThread}, "required_issue_ids": []string{local}}}
	testutil.Call(t, testHandler.baselineClauses, f.request("admin", "POST", "/baseline/clauses/"+env.clause+"/pending-versions", body, map[string]string{"clauseId": env.clause})).Want(200)
	plan := f.impactPlan(3, 4)
	if len(plan.Actions) != 4 {
		t.Fatal(plan)
	}
	dbfx.Cleanup(t, "DELETE FROM project_baseline_impact_action WHERE project_id=$1", f.project)
	dbfx.Cleanup(t, "DELETE FROM comment WHERE parent_id IN ($1,$2)", root, localRoot)
	// The initial scan still sees a started issue. The lock must see it finished.
	ctx := t.Context()
	tx, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "UPDATE issue SET status='done' WHERE id=$1", closed); err != nil {
		t.Fatal(err)
	}
	done := make(chan *testutil.Response, 1)
	go func() { done <- f.apply(plan) }()
	waitForBackendBlockedBy(t, ctx, int32(tx.Conn().PgConn().PID()))
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	var result impactResult
	(<-done).Want(200).JSON(&result)
	if len(result.Approvals) != 1 || result.Approvals[0].Progress.Missing != 1 || result.Approvals[0].Progress.CanActivate {
		t.Fatal("a reminder satisfied the required change", result.Approvals)
	}
	if len(result.Results) != 2 || result.NoThread != 1 || result.Skipped != 2 ||
		dbfx.Count(t, "SELECT count(*) FROM comment WHERE issue_id IN ($1,$2)", closed, noThread) != 0 ||
		dbfx.Count(t, "SELECT count(*) FROM comment WHERE parent_id=$1 AND content=$2", localRoot, "Baseline changed · rules&#35;BR&#45;1 · v3 → v4") != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM comment WHERE parent_id=$1 AND content=$2", root, "Baseline changed · Review the updated contract in this issue’s baseline references.") != 1 {
		t.Fatal(result)
	}
	removeProjectMemberRow(t, private.f.project, f.memberUser)
	recovered := dbfx.Comment(t, noThread, "Discussion after revocation")
	// Move in both directions. Each receipt now has exactly one visible project.
	dbfx.Exec(t, "UPDATE issue SET project_id=$2 WHERE id=$1", local, private.f.project)
	dbfx.Exec(t, "UPDATE issue SET project_id=$2 WHERE id=$1", visible, f.project)
	var revoked impactResult
	if text := f.apply(plan).Want(200).JSON(&revoked).Text(); len(revoked.Results) != 0 || len(revoked.SkippedActions) != 4 ||
		strings.Contains(text, visible) || strings.Contains(text, local) || strings.Contains(text, noThread) ||
		dbfx.Count(t, "SELECT count(*) FROM comment WHERE parent_id=$1", recovered) != 0 {
		t.Fatal(text)
	}
	for _, item := range revoked.SkippedActions {
		if item.Status != "inapplicable" || item.impactTarget != (impactTarget{}) {
			t.Fatal(item)
		}
	}
}

func TestImpactApplyConcurrentProjectDeletion(t *testing.T) {
	env, delivery := newIssueBaselineTestEnv(t, false), newBaselineWikiFixture(t)
	delivery.enable()
	issue := dbfx.Issue(t, "Review", testutil.Cols{"project_id": delivery.project, "status": "in_review"})
	issueBaselineTestRequest(env, "session", "POST", issue, issueBaselineTestBody(env, "follows", "", env.basis)).Want(200)
	root := dbfx.Comment(t, issue, "Discuss")
	dbfx.Cleanup(t, "DELETE FROM comment WHERE parent_id=$1", root)
	plan := env.f.impactPlan(1, 3)
	ctx := t.Context()
	hold, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer hold.Rollback(ctx)
	// Pause the reminder after locking the binding and before inserting its receipt.
	if _, err = hold.Exec(ctx, "SELECT id FROM comment WHERE id=$1 FOR UPDATE", root); err != nil {
		t.Fatal(err)
	}
	applied := make(chan *testutil.Response, 1)
	go func() { applied <- env.f.apply(plan) }()
	writer := waitForWaiterPIDBlockedBy(t, int(hold.Conn().PgConn().PID()), 5*time.Second)
	if writer == 0 {
		t.Fatal("apply did not reach the discussion lock")
	}
	deleted := make(chan error, 1)
	go func() {
		deleted <- pgx.BeginFunc(ctx, testPool, func(tx pgx.Tx) error {
			return deleteProjectEngineering(ctx, testHandler.Queries.WithTx(tx), parseUUID(testWorkspaceID), parseUUID(delivery.project))
		})
	}()
	waitForBackendBlockedBy(t, ctx, int32(writer))
	if err = hold.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err = <-deleted; err != nil {
		t.Fatal(err)
	}
	var result impactResult
	(<-applied).Want(200).JSON(&result)
	if len(result.Results) != 1 || dbfx.Count(t, "SELECT count(*) FROM project_baseline_impact_action WHERE target_project_id=$1", delivery.project) != 0 {
		t.Fatalf("missing reminder or orphaned receipt: %+v", result)
	}
}
