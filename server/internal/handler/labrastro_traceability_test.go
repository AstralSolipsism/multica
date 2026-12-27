package handler

import (
	"slices"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func (f baselineWikiFixture) matrix(query string) *testutil.Response {
	f.t.Helper()
	return testutil.Call(f.t, testHandler.traceability, f.request("member", "GET", "/baseline/traceability?"+query, nil, nil))
}

func TestTraceabilityWikiAndBindingHistory(t *testing.T) {
	source, target := newIssueBaselineTestEnv(t, true), newIssueBaselineTestEnv(t, false)
	f := target.f
	addProjectMemberRow(t, source.f.project, f.memberUser)
	f.create("session", "Delivery", "delivery", nil, nil, "## [BR-4] Delivery\nActive")
	dbfx.QueryRow(t, "SELECT id,effective_version_id FROM project_baseline_clause WHERE project_id=$1 AND clause_key='BR-4'", f.project).Scan(&target.clause, &target.basis)
	f.tryWrite("session", "delivery", map[string]any{"base_revision_number": 1, "content_markdown": "## [BR-4] Proposed\nDraft", "draft_clause_keys": []string{"BR-4"}}).Want(200)
	dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND version_state='draft'", target.clause).Scan(&target.target)
	bind := func(title, project, relation, basis, version string) string {
		id := dbfx.Issue(t, title, testutil.Cols{"project_id": project})
		issueBaselineTestRequest(target, "session", "POST", id, issueBaselineTestBody(target, relation, basis, version)).Want(200)
		return id
	}
	a := bind("Update checkout", source.f.project, "changes", target.basis, target.target)
	b := bind("Update payments", source.f.project, "changes", target.basis, target.target)
	v := bind("Check refund window", f.project, "verifies", "", target.basis)
	forward, _ := issueBaselineTestRead(t, target, "member", v)
	if item := forward.Items[0]; item.Title != "Delivery" || item.Target.RevisionNumber != 1 {
		t.Fatal(item)
	}
	for _, id := range []string{a, b} {
		testutil.Call(t, testHandler.UpdateIssue, f.request("session", "PUT", "/api/issues/"+id, map[string]any{"status": "done"}, map[string]string{"id": id})).Want(200)
	}
	testutil.Call(t, testHandler.UpdateIssue, f.request("session", "PUT", "/api/issues/"+a, map[string]any{"project_id": nil}, map[string]string{"id": a})).Want(200)
	check := func(n, restricted int) (traceRow, string) {
		t.Helper()
		var got struct {
			Items      []traceRow
			Restricted int `json:"restricted_cross_project_count"`
		}
		body := f.matrix("clause=BR-4").Want(200).JSON(&got).Text()
		if len(got.Items) != 1 || len(got.Items[0].Bindings) != n || got.Restricted != restricted {
			t.Fatal(body)
		}
		var page struct {
			Related    []wikiRelatedIssue `json:"related_issues"`
			Restricted int                `json:"restricted_cross_project_count"`
		}
		req := f.request("member", "GET", "/baseline/pages/delivery?with=links,backlinks,related_issues", nil, map[string]string{"page": "delivery"})
		pageBody := testutil.Call(t, testHandler.LabrastroReadWikiPage, req).Want(200).JSON(&page).Text()
		if len(page.Related) != n || page.Restricted != restricted {
			t.Fatal(pageBody)
		}
		for _, i := range page.Related {
			if !slices.Contains(i.Origins, "clause_binding") {
				t.Fatal(i)
			}
		}
		return got.Items[0], body + pageBody
	}
	row, _ := check(3, 0)
	for _, item := range row.Bindings {
		if item.IssueID == v {
			if item.Historical || !item.PinnedRevision || item.Target.RevisionNumber != 1 {
				t.Fatal(item)
			}
		} else if !item.Historical || item.Basis.RevisionNumber != 1 || item.Target.RevisionNumber != 2 || item.RelationKind != "changes" {
			t.Fatal(item)
		}
	}
	const md = "```c4\nspecification { element system tag contract }\n" +
		`model {
			payments = system 'Payments' {
				#contract
				metadata { path 'api/payments' test 'payments_test.go::TestRefundWindow' clauses ['delivery#BR-4'] }
			}
		}` + "\n```"
	f.create("session", "Map", "map", nil, nil, md)
	var byComponent struct{ Items []traceRow }
	f.matrix("component=payments").Want(200).JSON(&byComponent)
	if len(byComponent.Items) != 1 || byComponent.Items[0].Key != "BR-4" || len(byComponent.Items[0].Bindings) != 3 || len(byComponent.Items[0].Components) != 1 || !slices.Contains(byComponent.Items[0].Components[0].Tests, "payments_test.go::TestRefundWindow") {
		t.Fatal(byComponent)
	}
	f.fullWrite("session", "map", 1, strings.Replace(md, "payments =", "settlement =", 1))
	f.matrix("component=payments&state=needs_confirmation").Want(200).JSON(&byComponent)
	if len(byComponent.Items) != 1 || byComponent.Items[0].Components[0].Status != "renamed" {
		t.Fatal(byComponent)
	}
	f.tryWrite("session", "delivery", map[string]any{"base_revision_number": 2, "content_markdown": "## [BR-4] Proposed\nAmended", "draft_clause_keys": []string{"BR-4"}, "source_issue_id": v}).Want(200)
	row, _ = check(3, 0)
	if len(row.Sources) != 1 || row.Sources[0].Origin != "revision_source" || row.Sources[0].IssueID != v {
		t.Fatal(row.Sources)
	}
	removeProjectMemberRow(t, source.f.project, f.memberUser)
	denied := f.matrix("clause=BR-4&issue=" + b).Want(404).Text()
	if missing := f.matrix("issue=" + target.clause).Want(404).Text(); denied != missing || strings.Contains(denied, "restricted_cross_project_count") {
		t.Fatal(denied, missing)
	}
	row, body := check(1, 2)
	for _, secret := range []string{a, b, source.f.project, "Update checkout", "Update payments"} {
		if strings.Contains(body, secret) {
			t.Fatal("restricted issue exposed", body)
		}
	}
	if row.Current != traceability.NeedsConfirmation {
		t.Fatal(row.Current)
	}
	f.create("admin", "Incomplete", "incomplete", nil, nil, "## [AR-2] Draft\n```c4\nmodel { missing =\n```")
	f.matrix("component=payments").Want(422)
	var qualified struct{ Items []traceRow }
	f.matrix("clause=delivery%23BR-4").Want(200).JSON(&qualified)
	if len(qualified.Items) != 1 || qualified.Items[0].ClauseID != target.clause || len(qualified.Items[0].Bindings) != 1 {
		t.Fatal(qualified)
	}
	testutil.Call(t, testHandler.LabrastroPatchEngineering, f.request("session", "PATCH", "/engineering", map[string]any{"enabled": false}, nil)).Want(200)
	var history struct{ Items []traceRow }
	f.matrix("issue=" + v).Want(200).JSON(&history)
	if len(history.Items) != 1 || !history.Items[0].Bindings[0].Historical || history.Items[0].Current == traceability.Verified {
		t.Fatal(history)
	}
}

func traceDelivery(t *testing.T, f *baselineWikiFixture, issue string) (string, func(string, string, string, ...string) *testutil.Response) {
	t.Helper()
	for _, table := range []string{"issue_contract_assembly_receipt", "issue_review_verdict", "issue_pr_boundary_check"} {
		dbfx.Cleanup(t, "DELETE FROM "+table+" WHERE issue_id=$1", issue)
	}
	linkMergedGitHubPRForTest(t, issue, "payments")
	pr := githubPRIDForTest(t, "payments", 1)
	head, base := strings.Repeat("a", 40), strings.Repeat("b", 40)
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1,base_sha=$2 WHERE id=$3", head, base, pr)
	input := map[string]any{"pull_request_id": pr, "head_sha": head, "base_sha": base, "changed_files": []any{
		map[string]any{"path": "api/orders.go", "content": "package api\nimport \"shop/db\"\n"},
		map[string]any{"path": "go.mod", "context_only": true, "content": "module shop\n"},
	}}
	testutil.Call(t, testHandler.prBoundaryChecks, f.request("member", "POST", "/boundary-checks", input, map[string]string{"id": issue})).Want(200)
	context, _ := readContractContext(*f, issue, "member")
	return pr, func(actor, stage, passed string, refs ...string) *testutil.Response {
		t.Helper()
		input := map[string]any{"stage_kind": stage, "verdict": "approved", "pull_request_id": pr, "head_sha": head, "base_sha": base,
			"reviewed_paths": []string{"api/orders.go"}, "evidence_refs": refs, "contract_snapshot_sha256": context.Preview.SnapshotSHA256}
		if passed != "" {
			input["test_passed_refs"] = []string{passed}
		}
		return testutil.Call(t, testHandler.reviewVerdicts, f.request(actor, "POST", "/verdicts", input, map[string]string{"id": issue}))
	}
}

func TestTraceabilityWorkflowSources(t *testing.T) {
	for _, reviewer := range []string{"leader", "expert"} {
		t.Run(reviewer, func(t *testing.T) {
			env := newIssueBaselineTestEnv(t, false)
			f := env.f
			createTestCustomStatus(t, "qa", "started")
			createTestCustomStatus(t, "summarizing", "started")
			wf := createTestWorkflow(t, "Review "+workflowTestSuffix(), "in_review", "qa", "summarizing")
			setProjectWorkflow(t, f.project, map[string]any{"workflow_id": wf.ID}).Want(200)
			leader, runtime, daemon := createRuntimeGuardAgent(t, t.Context())
			squad := dbfx.Squad(t, "Reviewers", leader)
			qa := dbfx.Agent(t, "QA", runtime, testutil.Cols{"visibility": "workspace"})
			handoff := func(step, kind, id string) {
				setWorkflowHandoff(t, wf.ID, step, map[string]any{"handler": map[string]string{"type": kind, "id": id}}).Want(200)
			}
			handoff("in_review", "squad", squad)
			handoff("qa", "agent", qa)
			issue := dbfx.Issue(t, "Review checkout", testutil.Cols{"project_id": f.project})
			env.change(issue)
			_, post := traceDelivery(t, &f, issue)
			claim := func(agent string) {
				t.Helper()
				claimTaskForRuntimeGuard(t, runtime, daemon)
				f.agent = agent
				dbfx.QueryRow(t, "SELECT id FROM agent_task_queue WHERE issue_id=$1 AND agent_id=$2", issue, agent).Scan(&f.task)
			}
			advance := func(status string) {
				t.Helper()
				agentUpdateIssue(t, issue, f.agent, f.task, map[string]any{"status": status}).Want(200)
				if got := taskWorkflowStep(t, f.task); got != status {
					t.Fatalf("run step = %s, want %s", got, status)
				}
			}
			updateIssueForTest(t, issue, map[string]any{"status": "in_review"}).Want(200)
			claim(leader)
			post("member", "primary_review", "").Want(403)
			if reviewer == "expert" {
				dbfx.SquadMember(t, squad, "member", f.memberUser)
				post("member", "primary_review", "").Want(201)
				leaderTask := f.task
				assign := func(id string) {
					t.Helper()
					agentUpdateIssue(t, issue, leader, leaderTask, map[string]any{"assignee_type": "agent", "assignee_id": id}).Want(200)
					claim(id)
				}
				assign(dbfx.Agent(t, "Outside reviewer", runtime, testutil.Cols{"visibility": "workspace"}))
				post("task", "primary_review", "").Want(403)
				expert := dbfx.Agent(t, "Reviewer", runtime, testutil.Cols{"visibility": "workspace"})
				dbfx.SquadMember(t, squad, "agent", expert)
				assign(expert)
				post("task", "primary_review", "").Want(201)
				post("task", "re_review", "").Want(201)
			} else {
				// A claim made before step metadata was added still has its contract receipt.
				dbfx.Exec(t, "UPDATE agent_task_queue SET issue_snapshot=issue_snapshot-'workflow_step' WHERE id=$1", f.task)
				post("task", "primary_review", "").Want(201)
			}
			f.setRelease("enforce")
			advance("qa")
			post("task", "qa", "").Want(403)
			claim(qa)
			post("task", "qa", dbfx.Comment(t, issue, "Checkout passed")).Want(201)
			advance("summarizing")
			var list verdictList
			testutil.Call(t, testHandler.reviewVerdicts, f.request("member", "GET", "/verdicts", nil, map[string]string{"id": issue})).Want(200).JSON(&list)
			if len(list.Items) < 2 || slices.ContainsFunc(list.Items, func(v verdictItem) bool { return v.SourceMismatch }) {
				t.Fatal("advancing a run invalidated its verdict", list.Items)
			}
			read := func() traceRow {
				t.Helper()
				var result struct{ Items []traceRow }
				f.matrix("issue=" + issue).Want(200).JSON(&result)
				return result.Items[0]
			}
			want := traceability.Cells{
				Implementation: traceability.Verified, Tests: traceability.Verified, Review: traceability.Verified, QA: traceability.Verified,
			}
			if got := read(); got.Current != traceability.Verified || got.Bindings[0].Cells != want || got.Bindings[0].Verdicts[0].ActorID != qa {
				t.Fatal(got)
			}
			handoff("qa", "member", f.adminUser)
			if body := updateIssueForTest(t, issue, map[string]any{"status": "done"}).Want(409).Text(); !strings.Contains(body, "qa_source_mismatch") {
				t.Fatal(body)
			}
			if got := read(); got.Current == traceability.Verified || !got.Bindings[0].Verdicts[0].SourceMismatch || len(got.History) != len(list.Items) {
				t.Fatal(got)
			}
			handoff("qa", "agent", qa)
			updateIssueForTest(t, issue, map[string]any{"status": "done"}).Want(200)
			before := read()
			if reviewer == "expert" {
				dbfx.Exec(t, "DELETE FROM squad_member WHERE squad_id=$1 AND member_type='agent'", squad)
			} else {
				dbfx.Exec(t, "UPDATE squad SET archived_at=now() WHERE id=$1", squad)
			}
			// Only current applicability follows the roster. Completion history is immutable.
			if got := read(); before.Current != traceability.Verified || got.Current == traceability.Verified ||
				!got.Bindings[0].Verdicts[1].SourceMismatch || !slices.Equal(before.History, got.History) {
				t.Fatal(got)
			}
		})
	}
}

func TestTraceabilityUnboundReviewStep(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	wf := createTestWorkflow(t, "Review "+workflowTestSuffix(), "in_progress", "in_review")
	setProjectWorkflow(t, f.project, map[string]any{"workflow_id": wf.ID}).Want(200)
	agent, runtime, daemon := createRuntimeGuardAgent(t, t.Context())
	setWorkflowHandoff(t, wf.ID, "in_review", map[string]any{"handler": map[string]string{"type": "agent", "id": agent}}).Want(200)
	issue := dbfx.Issue(t, "Unbound", testutil.Cols{"project_id": f.project, "status": "in_progress"})
	_, post := traceDelivery(t, &f, issue)
	f.agent = agent
	f.task = dbfx.Task(t, agent, testutil.Cols{"issue_id": issue, "runtime_id": runtime, "workflow_step": "in_progress", "originator_user_id": testUserID, "accountable_user_id": testUserID})
	claimTaskForRuntimeGuard(t, runtime, daemon)
	agentUpdateIssue(t, issue, agent, f.task, map[string]any{"status": "in_review"}).Want(200)
	post("task", "admission", "").Want(403)
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed', completed_at=now() WHERE id=$1", f.task)
	claimTaskForRuntimeGuard(t, runtime, daemon)
	dbfx.QueryRow(t, "SELECT id FROM agent_task_queue WHERE issue_id=$1 AND id<>$2", issue, f.task).Scan(&f.task)
	post("task", "admission", "").Want(201)
	agentUpdateIssue(t, issue, agent, f.task, map[string]any{"status": "in_progress"}).Want(200)
	var list verdictList
	testutil.Call(t, testHandler.reviewVerdicts, f.request("member", "GET", "/verdicts", nil, map[string]string{"id": issue})).Want(200).JSON(&list)
	if len(list.Items) != 1 || list.Items[0].SourceMismatch {
		t.Fatal(list.Items)
	}
}

func TestTraceabilityCompletedActivation(t *testing.T) {
	env := newClauseDraft(t)
	f := env.f
	f.create("admin", "Design", "design", nil, nil, "## [AR-1] Model\n```c4\nspecification { element system }\n"+`model {
  api = system 'API' { metadata { path 'api' } }
  data = system 'Data' { metadata { path 'db' } }
  api -> data 'reads'
}`+"\n```")
	issue := dbfx.Issue(t, "Apply refund window", testutil.Cols{"project_id": f.project})
	env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{issue}})
	// Only BR-1 activates on completion. BR-2 stays pending for milestone 1.
	f.create("admin", "Policy", "policy", nil, nil, "## [BR-2] Policy\nOld")
	f.tryWrite("admin", "policy", map[string]any{"base_revision_number": 1, "content_markdown": "## [BR-2] Policy\nNext", "draft_clause_keys": []string{"BR-2"}}).Want(200)
	policy := issueBaselineTestEnv{f: f}
	dbfx.QueryRow(t, "SELECT clause_id,id FROM project_baseline_clause_version WHERE project_id=$1 AND version_state='draft'", f.project).Scan(&policy.clause, &policy.target)
	policy.approve(map[string]any{"kind": "milestone", "milestone": "M1"})
	env.milestone(issue, 1)
	issueBaselineTestRequest(policy, "member", "POST", issue, issueBaselineTestBody(policy, "follows", "", policy.target)).Want(200)
	env.change(issue)
	_, post := traceDelivery(t, &f, issue)
	post("member", "primary_review", "").Want(201)
	post("admin", "qa", dbfx.Comment(t, issue, "Refund test passed")).Want(201)
	read := func(key string, want traceability.State) traceBinding {
		t.Helper()
		var got struct{ Items []traceRow }
		f.matrix("clause=" + key + "&issue=" + issue).Want(200).JSON(&got)
		if len(got.Items) != 1 || got.Items[0].Current != want {
			t.Fatal(got)
		}
		return got.Items[0].Bindings[0]
	}
	checkID := read("BR-1", traceability.Verified).Patches[0].CheckID
	env.complete(env.target, issue)
	read("BR-1", traceability.Verified)
	testutil.Call(t, newEngineeringTestHandler().UpdateIssue, f.request("session", "PUT", "/api/issues/"+issue, map[string]any{"project_id": nil}, map[string]string{"id": issue})).Want(200)
	if dbfx.Count(t, "SELECT count(*) FROM project_engineering_issue_milestone WHERE issue_id=$1", issue) != 0 {
		t.Fatal("move retained the delivery milestone")
	}
	if b := read("BR-1", traceability.Verified); !b.Historical || b.Target.VersionState != "effective" || checkID == "" || b.Patches[0].CheckID != checkID {
		t.Fatal(b)
	}
	if b := read("BR-2", traceability.NeedsConfirmation); b.Target.VersionState != "approved_pending" || b.Verdicts[0].Validity != "stale_contract" {
		t.Fatal(b)
	}
	testutil.Call(t, testHandler.LabrastroPatchEngineering, f.request("session", "PATCH", "/engineering", map[string]any{"enabled": false}, nil)).Want(200)
	if b := read("BR-1", traceability.NeedsConfirmation); b.Cells.QA == traceability.Verified || b.Patches[0].CheckID != checkID {
		t.Fatal(b)
	}
}

func TestTraceabilityVersionedEvidence(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	issue := dbfx.Issue(t, "Apply refund window", testutil.Cols{"project_id": f.project})
	other := newIssueBaselineTestEnv(t, false)
	other.change(issue)
	env.change(issue)
	pr, post := traceDelivery(t, &f, issue)
	agent, runtime, daemon := createRuntimeGuardAgent(t, t.Context())
	dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "originator_user_id": testUserID, "accountable_user_id": testUserID})
	claimTaskForRuntimeGuard(t, runtime, daemon)
	progress := dbfx.Comment(t, issue, "Tests have not been run yet.")
	comment := dbfx.Comment(t, issue, "TestCheckout passed")
	file := unlinkedIssueAttachment(t, issue)
	read := func(state traceability.State) traceBinding {
		t.Helper()
		var result struct{ Items []traceRow }
		body := f.matrix("clause=BR-1&state=" + string(state)).Want(200).JSON(&result).Text()
		if len(result.Items) != 1 || len(result.Items[0].Bindings) != 1 {
			t.Fatal(state, body)
		}
		if history := result.Items[0].History; state == traceability.NeedsConfirmation && (len(history) == 0 || history[0].Revision != 3) {
			t.Fatal(history)
		}
		return result.Items[0].Bindings[0]
	}
	b := read(traceability.Unverified)
	if len(b.Receipts) != 1 || b.Receipts[0].Clause.RevisionNumber != 3 {
		t.Fatal(b)
	}
	note := dbfx.Comment(t, issue, "/note N/A tests "+b.ID+" "+env.target+"\nNo browser changes")
	post("member", "primary_review", "").Want(201)
	post("admin", "qa", "").Want(201)
	if got := read(traceability.Unverified); len(got.Notes) != 1 || got.Notes[0].CommentID != note {
		t.Fatal(got)
	}
	for _, ref := range []string{progress, file, note} {
		post("admin", "qa", "", ref).Want(201)
		if got := read(traceability.Unverified); got.Cells.Tests != traceability.Unverified || got.Cells.QA != traceability.Verified {
			t.Fatal(got)
		}
	}
	post("admin", "qa", note).Want(422)
	post("admin", "qa", file, file).Want(422)
	post("admin", "qa", "", file, file).Want(422)
	post("admin", "qa", dbfx.Comment(t, dbfx.Issue(t, "Other delivery"), "Passed")).Want(422)
	post("member", "qa", file).Want(201)
	if got := read(traceability.Unverified); got.Cells.QA == traceability.Verified || got.Cells.Review != traceability.Verified {
		t.Fatal(got)
	}
	post("admin", "qa", file, progress).Want(201)
	read(traceability.Verified)
	dbfx.Exec(t, "UPDATE comment SET revision=revision+1 WHERE id=$1", progress)
	read(traceability.Verified)
	post("admin", "qa", comment, file).Want(201)
	b = read(traceability.Verified)
	if len(b.Verdicts[0].Evidence) != 2 || b.Verdicts[0].Clause.RevisionNumber != 3 {
		t.Fatal(b)
	}
	dbfx.Exec(t, "UPDATE comment SET content='Changed', revision=revision+1 WHERE id=$1", comment)
	if b = read(traceability.NeedsConfirmation); b.Cells.Tests == traceability.Verified {
		t.Fatal(b)
	}
	var list verdictList
	testutil.Call(t, testHandler.reviewVerdicts, f.request("member", "GET", "/verdicts", nil, map[string]string{"id": issue})).Want(200).JSON(&list)
	if !slices.Equal(list.Items[0].EvidenceRefs, b.Verdicts[0].Evidence) || !slices.ContainsFunc(list.Items[0].EvidenceRefs, func(e traceability.Evidence) bool {
		return e.ID == comment && e.TestPassed && e.Unavailable && e.Revision == 1
	}) {
		t.Fatal(list.Items[0].EvidenceRefs)
	}
	post("admin", "qa", file).Want(201)
	f.tryWrite("session", "rules", map[string]any{"base_revision_number": 3, "content_markdown": "## [BR-1] New title\nDraft", "draft_clause_keys": []string{"BR-1"}}).Want(200)
	if b = read(traceability.Verified); b.Title != "One" || !b.PinnedRevision {
		t.Fatal(b)
	}
	testutil.Call(t, testHandler.UpdateIssue, f.request("session", "PUT", "/api/issues/"+issue, map[string]any{"status": "cancelled"}, map[string]string{"id": issue})).Want(200)
	if b = read(traceability.NeedsConfirmation); b.Verdicts[0].Latest || b.Cells.QA == traceability.Verified {
		t.Fatal(b)
	}
	testutil.Call(t, testHandler.UpdateIssue, f.request("session", "PUT", "/api/issues/"+issue, map[string]any{"status": "done"}, map[string]string{"id": issue})).Want(200)
	read(traceability.Verified)
	other.f.fullWrite("admin", "rules", 3, "Removed")
	if b = read(traceability.Verified); !b.Historical || !b.Verdicts[0].Latest || b.Verdicts[0].Validity != "valid" {
		t.Fatal(b)
	}
	dbfx.Exec(t, "UPDATE github_pull_request SET base_sha='new' WHERE id=$1", pr)
	if b = read(traceability.NeedsConfirmation); b.Verdicts[0].Validity != "stale_patch" {
		t.Fatal(b)
	}
	dbfx.Exec(t, "UPDATE github_pull_request SET base_sha=$1 WHERE id=$2", b.Verdicts[0].Base, pr)
	var target string
	dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND version_state='draft'", env.clause).Scan(&target)
	promote := func(action string, body any) {
		testutil.Call(t, testHandler.baselineClauses, f.request("admin", "POST", "/baseline/clauses/"+env.clause+"/"+action, body, map[string]string{"clauseId": env.clause})).Want(200)
	}
	promote("pending-versions", map[string]any{"clause_version_id": target, "activation_rule": "manual_decider", "applies_to_scope": map[string]string{"kind": "new_issues"}})
	read(traceability.Verified)
	promote("activate", map[string]string{"clause_version_id": target})
	if b = read(traceability.NeedsConfirmation); b.Verdicts[0].Clause.RevisionNumber != 3 || b.Cells.QA == traceability.Verified || b.Verdicts[0].Validity != "stale_contract" {
		t.Fatal(b)
	}
}
