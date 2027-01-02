package handler

import (
	"reflect"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/releasegate"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func (f baselineWikiFixture) setRelease(mode string) {
	f.t.Helper()
	testutil.Call(f.t, testHandler.releasePolicy, f.request("admin", "PATCH", "/engineering/release-policy", map[string]any{"release_gate_mode": mode}, nil)).Want(200)
}

func (f baselineWikiFixture) checkRelease(issue string, body map[string]any) *testutil.Response {
	f.t.Helper()
	return testutil.Call(f.t, testHandler.releaseCheck, f.request("session", "POST", "/release-check", body, map[string]string{"id": issue}))
}

func TestReleaseReadOnlyPreview(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	id := dbfx.Issue(t, "Preview", testutil.Cols{"project_id": f.project, "status": "in_progress"})
	pr, _ := traceDelivery(t, &f, id)
	dbfx.Exec(t, "UPDATE github_pull_request SET state='open' WHERE id=$1", pr)
	preview := func(query string) *testutil.Response {
		return testutil.Call(t, testHandler.releaseCheck, f.request("session", "GET", "/release-check?"+query, nil, map[string]string{"id": id}))
	}
	f.setRelease("warn")
	preview("target_status=done").Want(200)
	preview("pull_request_id=" + pr + "&expected_head_sha=" + strings.Repeat("a", 40) + "&expected_base_sha=" + strings.Repeat("b", 40)).Want(200)
	if dbfx.Count(t, "SELECT count(*) FROM project_engineering_release_audit WHERE issue_id=$1", id) != 0 ||
		dbfx.Count(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=$1", id) != 0 ||
		dbfx.Count(t, "SELECT count(*) FROM issue WHERE id=$1 AND status='in_progress' AND assignee_id IS NULL", id) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM github_pull_request WHERE id=$1 AND state='open'", pr) != 1 {
		t.Fatal("preview recorded, scheduled, advanced, reassigned or merged")
	}
	f.setRelease("enforce")
	wantBaselineWikiCode(t, updateIssueForTest(t, id, map[string]any{"status": "done"}), 409, "release_gate_blocked")
}

func TestReleaseWorkflowAndConcurrentRetarget(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	createTestCustomStatus(t, "qa", "started")
	createTestCustomStatus(t, "summarizing", "started")
	createTestCustomStatus(t, "delivered", "done")
	id := dbfx.Issue(t, "Deliver", testutil.Cols{"project_id": f.project})
	pr, record := traceDelivery(t, &f, id)
	advance := func(status string) *testutil.Response {
		return updateIssueForTest(t, id, map[string]any{"status": status})
	}
	for _, actor := range []string{"task", "member"} {
		testutil.Call(t, testHandler.releasePolicy, f.request(actor, "PATCH", "/engineering/release-policy", map[string]any{"release_gate_mode": "off"}, nil)).Want(403)
	}
	if strings.Contains(advance("qa").Want(200).Text(), "release_check") {
		t.Fatal("observe must be silent")
	}
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM project_engineering_release_audit WHERE issue_id=$1 AND release_gate_mode='observe' AND missing_items->0->>'code'='review_missing' AND jsonb_array_length(missing_items)=1", id).Scan(&count)
	if count != 1 {
		t.Fatal("expected review only", count)
	}
	f.setRelease("warn")
	if !strings.Contains(advance("summarizing").Want(200).Text(), "tests_missing") {
		t.Fatal("missing warning")
	}
	f.setRelease("off")
	advance("in_review").Want(200)
	advance("qa").Want(200)
	dbfx.QueryRow(t, "SELECT count(*) FROM project_engineering_release_audit WHERE issue_id=$1", id).Scan(&count)
	if count != 2 {
		t.Fatal("off audited")
	}
	f.setRelease("enforce")
	advance("in_review").Want(200)
	wantBaselineWikiCode(t, advance("qa"), 409, "release_gate_blocked")
	note := dbfx.Comment(t, id, "Not run")
	record("member", "primary_review", "", note).Want(201)
	advance("qa").Want(200)
	record("member", "qa", "").Want(201)
	failure := advance("summarizing").Want(409).Text()
	if !strings.Contains(failure, "independent_qa") || !strings.Contains(failure, "tests_missing") || !strings.Contains(failure, "recovery_action") {
		t.Fatal(failure)
	}
	record("admin", "qa", dbfx.Comment(t, id, "Passed")).Want(201)
	advance("summarizing").Want(200)
	var history []struct {
		Missing []struct{ Code string } `json:"missing_items"`
	}
	testutil.Call(t, testHandler.releaseCheck, f.request("session", "GET", "/release-check?history=true", nil, map[string]string{"id": id})).Want(200).JSON(&history)
	if len(history) < 2 || len(history[0].Missing) != 0 || history[1].Missing[0].Code != "independent_qa" {
		t.Fatal(history)
	}
	head, base := strings.Repeat("a", 40), strings.Repeat("b", 40)
	request := map[string]any{"url": "https://github.com/acme/" + id + "/pull/1", "head_sha": head, "base_sha": base}
	merge := func() *testutil.Response {
		return testutil.Call(t, testHandler.managedMerge, f.request("task", "POST", "/release-check", request, nil))
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET originator_user_id=$1,accountable_user_id=$1 WHERE id=$2", f.memberUser, f.task)
	var gate struct{ Attempts []string }
	merge().Want(200).JSON(&gate)
	if len(gate.Attempts) != 1 {
		t.Fatal(gate)
	}
	// The webhook can reach the server before gh exits.
	testHandler.auditObservedMerge(t.Context(), parseUUID(testWorkspaceID), parseUUID(id), parseUUID(pr), head, base)
	request["attempts"] = gate.Attempts
	merge().Want(204)
	delete(request, "attempts")
	testHandler.auditObservedMerge(t.Context(), parseUUID(testWorkspaceID), parseUUID(id), parseUUID(pr), head, base)
	dbfx.QueryRow(t, "SELECT count(*) FROM project_engineering_release_audit WHERE issue_id=$1 AND operation='external_merge_unverified'", id).Scan(&count)
	if count != 0 {
		t.Fatal("confirmed merge marked external")
	}

	tx, err := testPool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(t.Context())
	if _, err = tx.Exec(t.Context(), "UPDATE github_pull_request SET base_sha='retargeted' WHERE id=$1", pr); err != nil {
		t.Fatal(err)
	}
	result := make(chan *testutil.Response, 1)
	go func() { result <- advance("delivered") }()
	waitForLockWaiters(t, tx.Conn().PgConn().PID(), 1)
	if err = tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	if body := (<-result).Want(409).Text(); !strings.Contains(body, "review_stale_patch") || issueStatusForTest(t, id) != "summarizing" {
		t.Fatal(body)
	}
	wantBaselineWikiCode(t, merge(), 409, "release_gate_blocked")
	f.checkRelease(id, map[string]any{"pull_request_id": pr, "expected_head_sha": "other"}).Want(409)
	var batch struct {
		Updated int
		Results []batchIssueResult
	}
	plain := dbfx.Issue(t, "Notes", testutil.Cols{"project_id": f.project})
	updates := map[string]any{"issue_ids": []string{id, plain}, "updates": map[string]string{"status": "done"}, "dry_run": true}
	testutil.Call(t, testHandler.BatchUpdateIssues, newRequest("POST", "/api/issues/batch-update", updates)).Want(200).JSON(&batch)
	if batch.Updated != 0 || batch.Results[0].Code != "release_gate_blocked" || batch.Results[1].Outcome != "would_update" {
		t.Fatal(batch)
	}
	delete(updates, "dry_run")
	testutil.Call(t, testHandler.BatchUpdateIssues, newRequest("POST", "/api/issues/batch-update", updates)).Want(200).JSON(&batch)
	if batch.Updated != 1 || batch.Results[0].Code != "release_gate_blocked" || batch.Results[1].Outcome != "updated" {
		t.Fatal(batch)
	}
}

func TestReleaseTerminalReentry(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	f.setRelease("enforce")
	createTestCustomStatus(t, "qa", "started")
	createTestCustomStatus(t, "summarizing", "started")
	createTestCustomStatus(t, "delivered", "done")
	advance := func(id, status string) *testutil.Response {
		return updateIssueForTest(t, id, map[string]any{"status": status})
	}
	plain := dbfx.Issue(t, "Notes", testutil.Cols{"project_id": f.project})
	for _, status := range []string{"qa", "summarizing", "done"} {
		advance(plain, "cancelled").Want(200)
		advance(plain, status).Want(200)
	}
	advance(plain, "delivered").Want(200)
	advance(plain, "done").Want(200)
	advance(plain, "cancelled").Want(200)
	dbfx.Comment(t, plain, "Choose", testutil.Cols{"question": "{}"})
	if body := advance(plain, "done").Want(409).Text(); !strings.Contains(body, "open_question") || strings.Contains(body, "contract_unavailable") {
		t.Fatal(body)
	}

	id := dbfx.Issue(t, "Bound delivery", testutil.Cols{"project_id": f.project})
	issueBaselineTestRequest(env, "member", "POST", id, issueBaselineTestBody(env, "verifies", "", env.target)).Want(200)
	pr, record := traceDelivery(t, &f, id)
	advance(id, "cancelled").Want(200)
	if body := advance(id, "done").Want(409).Text(); !strings.Contains(body, "review_missing") || strings.Contains(body, "contract_unavailable") {
		t.Fatal(body)
	}
	advance(id, "in_progress").Want(200)
	record("member", "primary_review", "").Want(201)
	record("admin", "qa", dbfx.Comment(t, id, "Passed")).Want(201)
	advance(id, "cancelled").Want(200)
	advance(id, "done").Want(200)
	testutil.Call(t, testHandler.releaseCheck, f.request("session", "GET", "/release-check", nil, map[string]string{"id": id})).Want(200)
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha='new' WHERE id=$1", pr)
	if body := f.checkRelease(id, map[string]any{}).Want(409).Text(); !strings.Contains(body, "review_stale_patch") {
		t.Fatal(body)
	}
}

func TestReleaseProjectMove(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.setRelease("enforce")
	createTestCustomStatus(t, "qa", "started")
	standalone := dbfx.Issue(t, "Pending decision")
	dbfx.Comment(t, standalone, "Choose", testutil.Cols{"question": "{}"})
	change := map[string]any{"project_id": f.project, "status": "done"}
	if body := updateIssueForTest(t, standalone, change).Want(409).Text(); !strings.Contains(body, "open_question") {
		t.Fatal(body)
	}
	if dbfx.Count(t, "SELECT count(*) FROM issue WHERE id=$1 AND project_id IS NULL AND status='todo'", standalone) != 1 {
		t.Fatal("blocked update changed the issue")
	}
	source := dbfx.Project(t, "No engineering policy")
	wf := createTestWorkflow(t, "Delivery "+workflowTestSuffix(), "qa", "done")
	setProjectWorkflow(t, f.project, map[string]any{"workflow_id": wf.ID}).Want(200)
	id := dbfx.Issue(t, "Unreviewed change", testutil.Cols{"project_id": source, "status": "in_progress"})
	linkMergedGitHubPRForTest(t, id, "project-move")
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha='head', base_sha='base' WHERE id=$1", githubPRIDForTest(t, "project-move", 1))
	// No explicit status: the destination maps in_progress to qa.
	move := map[string]any{"before_id": nil, "after_id": nil, "project_id": f.project}
	req := withURLParam(newRequest("POST", "/api/issues/"+id+"/move", move), "id", id)
	if body := testutil.Call(t, testHandler.MoveIssue, req).Want(409).Text(); !strings.Contains(body, "review_missing") {
		t.Fatal(body)
	}
	for _, dry := range []bool{true, false} {
		_, batch, raw := batchUpdate(t, map[string]any{"issue_ids": []string{id}, "updates": change, "dry_run": dry})
		if resultFor(t, batch, id).Code != "release_gate_blocked" || batch.Updated != 0 {
			t.Fatal(raw)
		}
	}
	if dbfx.Count(t, "SELECT count(*) FROM issue WHERE id=$1 AND project_id=$2 AND status='in_progress'", id, source) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM project_engineering_release_audit WHERE issue_id=$1 AND project_id=$2 AND operation='qa' AND NOT allowed", id, f.project) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM project_engineering_release_audit WHERE issue_id=$1 AND project_id=$2 AND operation='done' AND NOT allowed", id, f.project) != 1 {
		t.Fatal("move and batch should roll back and audit the destination, except in dry run")
	}
	f.setRelease("warn")
	if body := updateIssueForTest(t, id, change).Want(200).Text(); !strings.Contains(body, "review_missing") ||
		dbfx.Count(t, "SELECT count(*) FROM project_engineering_release_audit WHERE issue_id=$1 AND project_id=$2 AND allowed", id, f.project) != 1 {
		t.Fatal(body)
	}
}

func TestReleaseProjectMovePinnedTests(t *testing.T) {
	const pending = "api/orders_test.go::TestNewWindow"
	for _, tc := range []struct {
		check  string
		status int
	}{{traceTestName, 409}, {pending, 200}} {
		t.Run(tc.check, func(t *testing.T) {
			source, dest := newBaselineWikiFixture(t), newBaselineWikiFixture(t)
			for _, f := range []baselineWikiFixture{source, dest} {
				f.enable()
				policy := map[string]any{"release_gate_mode": "enforce", "require_tests": true, "require_review": false, "require_qa": false, "require_boundary": false}
				testutil.Call(t, testHandler.releasePolicy, f.request("admin", "PATCH", "/engineering/release-policy", policy, nil)).Want(200)
			}
			id := dbfx.Issue(t, "Move at delivery", testutil.Cols{"project_id": source.project})
			dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE issue_id=$1", id)
			model := strings.Replace(traceTestModel(), "rules#BR-1", "design#AR-1", 1)
			source.create("admin", "Design", "design", nil, nil, model)
			source.tryWrite("admin", "design", map[string]any{"base_revision_number": 1, "draft_clause_keys": []string{"AR-1"},
				"content_markdown": strings.Replace(model, traceTestName, pending, 1)}).Want(200)
			env := issueBaselineTestEnv{f: source}
			dbfx.QueryRow(t, "SELECT clause_id,id FROM project_baseline_clause_version WHERE project_id=$1 AND version_state='draft'", source.project).Scan(&env.clause, &env.target)
			env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{id}})
			issueBaselineTestRequest(env, "member", "POST", id, issueBaselineTestBody(env, "verifies", "", env.target)).Want(200)
			pr, _ := traceDelivery(t, &source, id)
			traceSuccess(t, pr, tc.check)

			var before releasegate.Result
			source.checkRelease(id, map[string]any{"target_status": "done"}).Want(tc.status).JSON(&before)
			if len(before.Patches) != 1 {
				t.Fatal("expected one source comparison", before.Patches)
			}
			want := before.Patches[0]
			if want.Boundary != "passed" || want.CheckID == "" || want.BoundaryScope == nil || want.BoundaryScope.Repository != "github.com/acme/"+id {
				t.Fatal("missing source boundary report", want)
			}
			// Keep the pinned contract and test evidence. Only the destination
			// supplies the boundary model, and this destination has none.
			want.CheckID, want.Boundary, want.BoundaryScope = "", "no_model", nil
			move := updateIssueForTest(t, id, map[string]any{"project_id": dest.project, "status": "done"})
			var audit []releasegate.TestReport
			dbfx.QueryRow(t, "SELECT test_evidence FROM project_engineering_release_audit WHERE issue_id=$1 AND project_id=$2 AND operation='done'", id, dest.project).Scan(&audit)
			if move.Code != tc.status || !reflect.DeepEqual(audit, []releasegate.TestReport{want}) {
				t.Fatalf("want %d %+v, move %d %+v", tc.status, want, move.Code, audit)
			}
			if targets := audit[0].Targets; len(targets) != 1 || targets[0].Version != env.target {
				t.Fatal("expected the pending version in the destination audit", targets)
			}
			evidence := audit[0].TestEvidence
			if tc.status == 409 {
				if len(evidence) != 1 || evidence[0].Accepted || evidence[0].Reason != "case_not_run" || !strings.Contains(move.Text(), "tests_missing") {
					t.Fatal(move.Text(), evidence)
				}
			} else if len(evidence) != 1 || evidence[0].Source != "ci" || !evidence[0].Accepted || evidence[0].Test != pending {
				t.Fatal(evidence)
			}
		})
	}
}

func TestReleaseBoundChanges(t *testing.T) {
	for _, rule := range []string{"on_bound_issues_done", "manual_decider"} {
		t.Run(rule, func(t *testing.T) {
			source, target := newBaselineWikiFixture(t), newBaselineWikiFixture(t)
			source.enable()
			target.enable()
			source.setRelease("enforce")
			target.create("admin", "Rules", "rules", nil, nil, "## [BR-4] Terms\nv1")
			target.tryWrite("admin", "rules", map[string]any{"base_revision_number": 1, "content_markdown": "## [BR-4] Terms\nv2", "draft_clause_keys": []string{"BR-4"}}).Want(200)
			env := issueBaselineTestEnv{f: target}
			dbfx.QueryRow(t, "SELECT id,effective_version_id FROM project_baseline_clause WHERE project_id=$1", target.project).Scan(&env.clause, &env.basis)
			dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND version_state='draft'", env.clause).Scan(&env.target)
			dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE clause_id=$1", env.clause)
			cols := testutil.Cols{"project_id": source.project}
			a, b, verify := dbfx.Issue(t, "First", cols), dbfx.Issue(t, "Last", cols), dbfx.Issue(t, "Verification", cols)
			approved := map[string]any{"clause_version_id": env.target, "activation_rule": rule, "applies_to_scope": map[string]any{"kind": "bound_issues", "issue_ids": []string{a, b, verify}}}
			testutil.Call(t, testHandler.baselineClauses, target.request("admin", "POST", "/pending-versions", approved, map[string]string{"clauseId": env.clause})).Want(200)
			env.complete(env.basis, dbfx.Issue(t, "Unbound", cols))
			env.change(a)
			env.change(b)
			issueBaselineTestRequest(env, "member", "POST", verify, issueBaselineTestBody(env, "verifies", "", env.target)).Want(200)
			_, record := traceDelivery(t, &source, a)
			record("member", "primary_review", "").Want(201)
			record("admin", "qa", dbfx.Comment(t, a, "Passed")).Want(201)
			env.complete(env.basis, a)
			updateIssueForTest(t, b, map[string]any{"status": "cancelled"}).Want(200)
			var current string
			dbfx.QueryRow(t, "SELECT effective_version_id FROM project_baseline_clause WHERE id=$1", env.clause).Scan(&current)
			if current != env.basis {
				t.Fatal("cancel triggered activation")
			}
			updateIssueForTest(t, b, map[string]any{"status": "in_progress"}).Want(200)
			expected := env.target
			if rule == "manual_decider" {
				expected = env.basis
			}
			env.complete(expected, b, dbfx.Issue(t, "Batch companion", cols))
			var basis, snapshot string
			dbfx.QueryRow(t, "SELECT basis_clause_version_id,target_clause_version_id FROM issue_baseline_clause_binding WHERE issue_id=$1", a).Scan(&basis, &snapshot)
			if basis != env.basis || snapshot != env.target {
				t.Fatal(basis, snapshot)
			}
		})
	}
}

func TestReleaseScopeAndQuestions(t *testing.T) {
	env := newClauseDraft(t)
	f := env.f
	a, b := dbfx.Issue(t, "Approved", testutil.Cols{"project_id": f.project}), dbfx.Issue(t, "Outside", testutil.Cols{"project_id": f.project})
	env.change(b)
	if body := f.checkRelease(b, map[string]any{}).Want(200).Text(); !strings.Contains(body, "contract_unavailable") {
		t.Fatal(body)
	}
	destination := newBaselineWikiFixture(t)
	destination.enable()
	destination.setRelease("enforce")
	if body := updateIssueForTest(t, b, map[string]any{"project_id": destination.project, "status": "done"}).Want(409).Text(); !strings.Contains(body, "contract_unavailable") {
		t.Fatal("moving dropped a draft binding", body)
	}
	env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{a}})
	f.setRelease("enforce")
	updateIssueForTest(t, b, map[string]any{"status": "cancelled"}).Want(200)
	if body := updateIssueForTest(t, b, map[string]any{"status": "done"}).Want(409).Text(); !strings.Contains(body, "contract_unavailable") {
		t.Fatal(body)
	}
	f.setRelease("observe")
	env.complete(env.basis, b)
	env.change(a)
	question := dbfx.Comment(t, a, "Choose")
	dbfx.Exec(t, "UPDATE comment SET question='{}' WHERE id=$1", question)
	f.setRelease("enforce")
	if body := updateIssueForTest(t, a, map[string]any{"status": "done"}).Want(409).Text(); !strings.Contains(body, "open_question") {
		t.Fatal(body)
	}
	dbfx.Exec(t, "UPDATE comment SET question_answered_at=now() WHERE id=$1", question)
	env.complete(env.target, a)
}

func TestReleaseHistoricalPRLinks(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.setRelease("enforce")
	id := dbfx.Issue(t, "Delivery", testutil.Cols{"project_id": f.project})
	done := dbfx.Issue(t, "Prerequisite", testutil.Cols{"project_id": f.project, "status": "done"})
	cancelled := dbfx.Issue(t, "Duplicate", testutil.Cols{"project_id": f.project, "status": "cancelled"})
	linkMergedGitHubPRForTest(t, done, id)
	linkMergedGitHubPRForTest(t, cancelled, id)
	pr, record := traceDelivery(t, &f, id)
	record("member", "primary_review", "").Want(201)
	record("admin", "qa", dbfx.Comment(t, id, "Passed")).Want(201)
	dbfx.Exec(t, "UPDATE agent_task_queue SET originator_user_id=$1, accountable_user_id=$1, issue_id=$2 WHERE id=$3", f.memberUser, id, f.task)
	head, base := strings.Repeat("a", 40), strings.Repeat("b", 40)
	merge := func(attempts []string) *testutil.Response {
		body := map[string]any{"url": "https://github.com/acme/" + id + "/pull/1", "head_sha": head, "base_sha": base, "attempts": attempts}
		return testutil.Call(t, testHandler.managedMerge, f.request("task", "POST", "/release-check", body, nil))
	}
	var gate struct{ Attempts []string }
	merge(nil).Want(200).JSON(&gate)
	if len(gate.Attempts) != 1 {
		t.Fatal(gate)
	}
	merge(gate.Attempts).Want(204)
	for _, issue := range []string{id, done, cancelled} {
		testHandler.auditObservedMerge(t.Context(), parseUUID(testWorkspaceID), parseUUID(issue), parseUUID(pr), head, base)
	}
	if dbfx.Count(t, "SELECT count(*) FROM project_engineering_release_audit WHERE issue_id=$1 AND operation='managed_merge'", id) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM project_engineering_release_audit WHERE issue_id IN ($1,$2)", done, cancelled) != 0 {
		t.Fatal("only the active delivery should be audited")
	}
	dbfx.Exec(t, "DELETE FROM issue_pull_request WHERE issue_id=$1 AND pull_request_id=$2", id, pr)
	if body := merge(nil).Want(409).Text(); !strings.Contains(body, "pr_not_linked") {
		t.Fatal("historical links bypassed the running task", body)
	}
}

func TestReleaseUnsyncedManagedMerge(t *testing.T) {
	for _, mode := range []string{"observe", "warn"} {
		t.Run(mode, func(t *testing.T) {
			f := newBaselineWikiFixture(t)
			f.enable()
			if mode == "warn" {
				f.setRelease(mode)
			}
			id := dbfx.Issue(t, "Unsynced PR", testutil.Cols{"project_id": f.project})
			dbfx.Exec(t, "UPDATE agent_task_queue SET originator_user_id=$1, accountable_user_id=$1, issue_id=$2 WHERE id=$3", f.memberUser, id, f.task)
			url := "https://github.com/acme/" + mode + "/pull/1"
			check := func(url string, attempts []string) *testutil.Response {
				body := map[string]any{"url": url, "head_sha": "head", "base_sha": "base", "attempts": attempts}
				return testutil.Call(t, testHandler.managedMerge, f.request("task", "POST", "/release-check", body, nil))
			}
			var gate struct{ Attempts []string }
			check(url, nil).Want(200).JSON(&gate)
			if len(gate.Attempts) != 1 {
				t.Fatal(gate)
			}
			check(url+"2", gate.Attempts).Want(204)
			if dbfx.Count(t, "SELECT count(*) FROM project_engineering_release_audit WHERE id=$1 AND operation='gh_preflight' AND pull_request_id IS NULL", gate.Attempts[0]) != 1 {
				t.Fatal("receipt matched a different PR")
			}
			if mode == "warn" {
				check(url, gate.Attempts).Want(204) // Webhook arrives after the receipt.
			}
			linkMergedGitHubPRForTest(t, id, mode)
			pr := githubPRIDForTest(t, mode, 1)
			dbfx.Exec(t, "UPDATE github_pull_request SET head_sha='head', base_sha='base' WHERE id=$1", pr)
			observe := func() {
				testHandler.auditObservedMerge(t.Context(), parseUUID(testWorkspaceID), parseUUID(id), parseUUID(pr), "head", "base")
			}
			observe()
			if mode == "observe" {
				check(url, gate.Attempts).Want(204) // Local sync ran before confirmation.
			}
			observe()
			if dbfx.Count(t, "SELECT count(*) FROM project_engineering_release_audit WHERE id=$1 AND operation='managed_merge' AND pull_request_id=$2", gate.Attempts[0], pr) != 1 ||
				dbfx.Count(t, "SELECT count(*) FROM project_engineering_release_audit WHERE issue_id=$1 AND operation='external_merge_unverified'", id) != 0 {
				t.Fatal("managed merge not reconciled")
			}
		})
	}
}

func TestExternalMergeReleaseAudit(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.setRelease("enforce")
	const secret = "release-test"
	issue, installation := setupPRTestIssue(t, t.Context(), secret)
	updateIssueForTest(t, issue.ID, map[string]any{"project_id": f.project}).Want(200)
	setWorkspacePRMergeStatusForTest(t, "done")
	firePullRequestWebhook(t, secret, issue.Identifier, installation, "release-test", 1, "merged")
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM project_engineering_release_audit WHERE issue_id=$1 AND operation='external_merge_unverified' AND NOT allowed", issue.ID).Scan(&count)
	if count != 1 || issueStatusForTest(t, issue.ID) == "done" {
		t.Fatal("unverified external merge", count)
	}
}

func TestReleaseBoundaryOnResubmission(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	id := dbfx.Issue(t, "Review model", testutil.Cols{"project_id": f.project})
	for _, table := range []string{"issue_contract_assembly_receipt", "issue_review_verdict", "issue_pr_boundary_check"} {
		dbfx.Cleanup(t, "DELETE FROM "+table+" WHERE issue_id=$1", id)
	}
	linkMergedGitHubPRForTest(t, id, "model")
	pr := githubPRIDForTest(t, "model", 1)
	head, base := strings.Repeat("a", 40), strings.Repeat("b", 40)
	submit := func() {
		dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1,base_sha=$2,state='open',changed_files=2 WHERE id=$3", head, base, pr)
		updateIssueForTest(t, id, map[string]any{"status": "in_review"}).Want(200)
	}
	check := func(status int, expected ...string) {
		t.Helper()
		body := f.checkRelease(id, map[string]any{"pull_request_id": pr, "expected_head_sha": head, "expected_base_sha": base}).Want(status).Text()
		for _, code := range expected {
			if !strings.Contains(body, code) {
				t.Fatal(code, body)
			}
		}
	}
	approve := func(review string) {
		context, _ := readContractContext(f, id, "member")
		input := map[string]any{"stage_kind": review, "verdict": "approved", "head_sha": head, "base_sha": base, "pull_request_id": pr,
			"reviewed_paths": []string{"api/orders.go"}, "contract_snapshot_sha256": context.Preview.SnapshotSHA256}
		testutil.Call(t, testHandler.reviewVerdicts, f.request("member", "POST", "/verdicts", input, map[string]string{"id": id})).Want(201)
		input["stage_kind"] = "qa"
		input["test_passed_refs"] = []string{dbfx.Comment(t, id, "Passed")}
		testutil.Call(t, testHandler.reviewVerdicts, f.request("admin", "POST", "/verdicts", input, map[string]string{"id": id})).Want(201)
	}
	submitFiles := func(path, dep, module string) *testutil.Response {
		t.Helper()
		files := []any{map[string]any{"path": "api/notes.md", "imports": []any{}}}
		if path != "" {
			files = append(files, map[string]any{"path": path, "content": "package api\nimport \"" + dep + "\"\n"})
		}
		if module != "" {
			files = append(files, map[string]any{"path": "go.mod", "context_only": true, "content": "module " + module + "\n"})
		}
		body := map[string]any{"head_sha": head, "base_sha": base, "pull_request_id": pr, "changed_files": files}
		return testutil.Call(t, testHandler.prBoundaryChecks, f.request("member", "POST", "/boundary-checks", body, map[string]string{"id": id}))
	}
	run := func(path, dep, module, status string) string {
		t.Helper()
		var report boundaryResponse
		submitFiles(path, dep, module).Want(200).JSON(&report)
		if report.Status != status {
			t.Fatal(report.Status, string(report.Findings))
		}
		return report.ID.String()
	}
	submit()
	approve("primary_review")
	check(200, `"missing_items":[]`)
	const model = "## [AR-1] Model\n```c4\nspecification { element system }\nmodel {\n  api = system 'API' { metadata { path 'api' } }\n  data = system 'Data' { metadata { path 'db' } }\n}\n```\n"
	f.create("admin", "Design", "design", nil, nil, model)
	check(200, "boundary_missing")
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM issue_pr_boundary_check WHERE issue_id=$1", id).Scan(&count)
	if count != 0 {
		t.Fatal("workflow fabricated a boundary report")
	}
	f.setRelease("enforce")
	check(409, "boundary_missing")
	run("api/orders.go", "time", "shop", "passed")
	check(200, `"missing_items":[]`)
	dbfx.Exec(t, "UPDATE github_pull_request SET changed_files=3 WHERE id=$1", pr)
	check(409, "boundary_stale")
	dbfx.Exec(t, "UPDATE github_pull_request SET changed_files=2 WHERE id=$1", pr)
	f.setRelease("observe")
	check(200, `"missing_items":[]`)
	report := run("api/orders.go", "shop/db", "", "passed_with_unknowns")
	check(200, "boundary_uncertain", report, "api/orders.go:2", "go.mod", "boundary-check run")
	f.setRelease("enforce")
	check(409, "boundary_uncertain", report, "api/orders.go:2", "go.mod", "boundary-check run")
	dbfx.QueryRow(t, `SELECT count(*) FROM project_engineering_release_audit
		WHERE issue_id=$1 AND missing_items->0->>'code'='boundary_uncertain'
		  AND ((release_gate_mode='observe' AND allowed) OR (release_gate_mode='enforce' AND NOT allowed))`, id).Scan(&count)
	if count != 2 {
		t.Fatal("expected both decisions for the same incomplete report", count)
	}
	run("unmapped/helper.go", "shop/db", "shop", "passed_with_unknowns")
	check(409, "boundary_uncertain")
	setBoundary := func(required bool) {
		testutil.Call(t, testHandler.releasePolicy, f.request("admin", "PATCH", "/engineering/release-policy", map[string]any{"require_boundary": required}, nil)).Want(200)
	}
	setBoundary(false)
	check(200, `"missing_items":[]`)
	setBoundary(true)
	report = run("api/orders.go", "shop/db", "shop", "violated")
	f.setRelease("observe")
	check(200, "boundary_violated")
	f.setRelease("enforce")
	check(409, "boundary_violated")
	// A supporting manifest cannot stand in for the changed source file.
	wantBaselineWikiCode(t, submitFiles("", "", "shop"), 422, "incomplete_patch")
	testHandler.broadcastPRSnapshotApplied(t.Context(), parseUUID(pr))
	if got := f.boundaryReport(id); got.ID.String() != report || got.Status != "violated" {
		t.Fatal("partial retry displaced the complete report", got)
	}
	check(409, "boundary_violated")
	f.tryWrite("admin", "design", map[string]any{"base_revision_number": 1, "content_markdown": strings.Replace(model, "\n}", "\n  api -> data 'reads'\n}", 1)}).Want(200)
	check(409, "boundary_stale")
	run("api/orders.go", "shop/db", "shop", "passed")
	check(200, `"missing_items":[]`)
	updateIssueForTest(t, id, map[string]any{"status": "in_progress"}).Want(200)
	head = strings.Repeat("c", 40)
	submit()
	check(409, "boundary_stale", "review_stale_patch", "qa_stale_patch", "tests_missing")
	approve("re_review")
	check(409, "boundary_stale")
	report = run("api/orders.go", "shop/db", "shop", "passed")
	check(200, `"missing_items":[]`)
	// An older server writes the column defaults during a rolling upgrade.
	dbfx.Exec(t, "UPDATE issue_pr_boundary_check SET input_sha256=DEFAULT, changed_paths=DEFAULT WHERE id=$1", report)
	check(200, `"allowed":true`, `"missing_items":[]`)
	updateIssueForTest(t, id, map[string]any{"status": "done"}).Want(200)
}

func TestEngineeringDefaultWorkflow(t *testing.T) {
	f := newBaselineWikiFixture(t)
	id := dbfx.Issue(t, "Human review", testutil.Cols{"project_id": f.project})
	args := map[string]string{"id": id}
	check := func() *testutil.Response {
		return testutil.Call(t, testHandler.prBoundaryChecks, f.request("member", "POST", "/boundary-checks", map[string]string{"head_sha": "abc"}, args))
	}
	wantBaselineWikiCode(t, check(), 409, "engineering_disabled")
	f.enable()
	f.setRelease("enforce")
	_, record := traceDelivery(t, &f, id)
	record("member", "primary_review", dbfx.Comment(t, id, "Passed")).Want(201)
	done := func() *testutil.Response { return f.checkRelease(id, map[string]any{"target_status": "done"}) }
	if !strings.Contains(done().Want(409).Text(), "qa_missing") {
		t.Fatal("missing independent QA")
	}
	setQA := func(required bool) {
		testutil.Call(t, testHandler.releasePolicy, f.request("admin", "PATCH", "/engineering/release-policy", map[string]bool{"require_qa": required}, nil)).Want(200)
	}
	setQA(false)
	done().Want(200)
	setQA(true)
	wf := createTestWorkflow(t, "Delivery "+workflowTestSuffix(), "in_review")
	setProjectWorkflow(t, f.project, map[string]any{"workflow_id": wf.ID}).Want(200)
	done().Want(409)
	f.disable()
	wantBaselineWikiCode(t, check(), 409, "engineering_disabled")
	record("admin", "qa", "").Want(409)
	done().Want(200)
	f.enable()
	if dbfx.Count(t, "SELECT count(*) FROM project WHERE id=$1 AND workflow_id=$2", f.project, wf.ID) != 1 {
		t.Fatal("workflow changed on restart")
	}
	done().Want(409)
	record("admin", "qa", "").Want(201)
	updateIssueForTest(t, id, map[string]any{"status": "done"}).Want(200)
}
