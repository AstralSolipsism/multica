package handler

import (
	"strings"
	"testing"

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
		dbfx.Count(t, "SELECT count(*) FROM comment WHERE issue_id=$1 AND parent_id=$2", review, root) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM issue WHERE project_id=$1 AND title='Align billing with BR-1' AND assignee_id IS NULL AND description LIKE '%history=1&page=rules&rev=3&section=BR-1&tab=wiki%'", f.project) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM issue_baseline_clause_binding WHERE issue_id=$1 AND relation_kind='changes' AND basis_clause_version_id=$2 AND target_clause_version_id=$3", gap, env.basis, env.target) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM issue i JOIN issue_baseline_clause_binding b ON b.issue_id=i.id WHERE i.id=$1 AND i.priority='high' AND i.description LIKE 'Keep this%v1 → v3' AND b.target_clause_version_id=$2", queued, env.target) != 1 ||
		dbfx.Count(t, "SELECT count(*) FROM issue_baseline_clause_binding WHERE issue_id IN ($1,$2) AND target_clause_version_id=$3", review, done, env.basis) != 2 {
		t.Fatal(ids, result)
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
	visible, closed, noThread := bind(private.f.project), bind(f.project), bind(f.project)
	bind(f.project)
	root := dbfx.Comment(t, visible, "Discuss")
	f.tryWrite("admin", "rules", map[string]any{"base_revision_number": 3, "content_markdown": "## [BR-1] One\nPending", "draft_clause_keys": []string{"BR-1"}}).Want(200)
	if got := f.impactPlan(3, 4); len(got.Actions) != 0 {
		t.Fatal(got)
	}
	var pending string
	if err := testPool.QueryRow(t.Context(), "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND version_state='draft'", env.clause).Scan(&pending); err != nil {
		t.Fatal(err)
	}
	body := map[string]any{"clause_version_id": pending, "activation_rule": "manual_decider", "applies_to_scope": map[string]any{"kind": "bound_issues", "issue_ids": []string{visible, closed, noThread}}}
	testutil.Call(t, testHandler.baselineClauses, f.request("admin", "POST", "/baseline/clauses/"+env.clause+"/pending-versions", body, map[string]string{"clauseId": env.clause})).Want(200)
	plan := f.impactPlan(3, 4)
	if len(plan.Actions) != 3 {
		t.Fatal(plan)
	}
	dbfx.Exec(t, "UPDATE issue SET status='done' WHERE id=$1", closed)
	dbfx.Cleanup(t, "DELETE FROM project_baseline_impact_action WHERE project_id=$1", f.project)
	dbfx.Cleanup(t, "DELETE FROM comment WHERE parent_id=$1", root)
	var result impactResult
	f.apply(plan).Want(200).JSON(&result)
	if len(result.Results) != 1 || result.Results[0].IssueID != visible || result.NoThread != 1 || result.Skipped != 2 ||
		dbfx.Count(t, "SELECT count(*) FROM comment WHERE issue_id IN ($1,$2) OR (parent_id=$3 AND content LIKE '%BR-1%')", closed, noThread, root) != 0 {
		t.Fatal(result)
	}
	removeProjectMemberRow(t, private.f.project, f.memberUser)
	if text := f.apply(plan).Want(200).JSON(&result).Text(); len(result.Results) != 0 || strings.Contains(text, visible) {
		t.Fatal(text)
	}
}
