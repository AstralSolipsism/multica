package handler

import (
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/engineering/releasegate"
	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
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
	return traceRepoDelivery(t, f, issue, issue)
}

func traceRepoDelivery(t *testing.T, f *baselineWikiFixture, issue, repo string) (string, func(string, string, string, ...string) *testutil.Response) {
	t.Helper()
	linkMergedGitHubPRForTest(t, issue, repo)
	pr := githubPRIDForTest(t, repo, 1)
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
			pr, post := traceDelivery(t, &f, issue)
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
				request := qaRecheckRequest(f, issue, pr, "api/orders.go")
				wantBaselineWikiCode(t, testutil.Call(t, testHandler.reviewVerdicts, f.request("task", "POST", "/verdicts", request, map[string]string{"id": issue})), 403, "review_source_mismatch")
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
			if len(list.Items) < 2 || list.Items[0].QA == nil || list.Items[0].QA.Handler.ID != qa || list.Items[0].QA.ClaimedStep != "qa" || slices.ContainsFunc(list.Items, func(v verdictItem) bool { return v.SourceMismatch }) {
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
			// Changing the next signer cannot revoke a valid attestation.
			post("task", "qa", "").Want(403)
			f.checkRelease(issue, map[string]any{"target_status": "done"}).Want(200)
			if got := read(); got.Current != traceability.Verified || got.Bindings[0].Verdicts[0].ActorID != qa || len(got.History) != len(list.Items) {
				t.Fatal(got)
			}
			// Unstamped records retain the previous conservative check.
			dbfx.Exec(t, "UPDATE issue_review_verdict SET qa_record=NULL WHERE issue_id=$1 AND stage_kind='qa'", issue)
			if body := f.checkRelease(issue, map[string]any{"target_status": "done"}).Want(409).Text(); !strings.Contains(body, "qa_source_mismatch") {
				t.Fatal(body)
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

func TestTraceabilityQASquadRevocation(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	createTestCustomStatus(t, "qa", "started")
	wf := createTestWorkflow(t, "QA "+workflowTestSuffix(), "in_progress", "qa")
	setProjectWorkflow(t, f.project, map[string]any{"workflow_id": wf.ID}).Want(200)
	squad := dbfx.Squad(t, "QA", f.agent)
	member := dbfx.SquadMember(t, squad, "member", f.memberUser)
	setWorkflowHandoff(t, wf.ID, "qa", map[string]any{"handler": map[string]string{"type": "squad", "id": squad}}).Want(200)
	issue := dbfx.Issue(t, "Checkout", testutil.Cols{"project_id": f.project})
	env.change(issue)
	_, post := traceDelivery(t, &f, issue)
	f.setRelease("enforce")
	post("admin", "primary_review", "").Want(201)
	passed := dbfx.Comment(t, issue, "Checkout passed")
	post("member", "qa", passed).Want(201)
	dbfx.Exec(t, "DELETE FROM squad_member WHERE id=$1", member)
	wantBaselineWikiCode(t, post("member", "qa", passed), 403, "review_source_mismatch")
	f.checkRelease(issue, map[string]any{"target_status": "done"}).Want(200)
	var got struct{ Items []traceRow }
	f.matrix("issue=" + issue).Want(200).JSON(&got)
	if row := got.Items[0]; row.Current != traceability.Verified || row.Bindings[0].Verdicts[0].ActorID != f.memberUser {
		t.Fatal(row)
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

const traceModel = "## [AR-1] Model\n```c4\nspecification { element system }\n" + `model {
  api = system 'API' { metadata { path 'api' } }
  data = system 'Data' { metadata { path 'db' } }
  api -> data 'reads'
}` + "\n```"

const traceTestName = "api/orders_test.go::TestWindow"
const traceDetails = "https://github.com/example/shop/actions/runs/123/job/456"

func traceTestModel() string {
	return strings.Replace(traceModel, "path 'api'", "path 'api' clause 'rules#BR-1' test '"+traceTestName+"'", 1)
}

func traceSuccess(t *testing.T, pr, test string) {
	t.Helper()
	dbfx.Cleanup(t, "DELETE FROM github_pull_request_check_run WHERE pr_id=$1", pr)
	dbfx.Exec(t, "UPDATE github_pull_request SET installation_id=1,snapshot_head_sha=head_sha,snapshot_fetched_at=now() WHERE id=$1", pr)
	pins, err := snapshotTestPins(t.Context(), testHandler.Queries, parseUUID(testWorkspaceID), parseUUID(pr))
	if err != nil || len(pins) == 0 {
		t.Fatal(pins, err)
	}
	now := time.Now().UTC()
	_, name, _ := strings.Cut(test, "::")
	report := clauses.TestRun{Pins: pins, RunIdentity: clauses.RunIdentity{RunID: 123, Attempt: 1, CheckID: 456, Commit: "merge", ReportRef: traceDetails, Environment: map[string]string{"GOVERSION": "go1.27"}, FrozenAt: now.Add(-time.Second)}, Cases: []clauses.TestCase{{Test: test, CaseID: "shop/api::" + name, Started: now, Finished: now, Result: "pass"}}}
	dbfx.Exec(t, "INSERT INTO github_pull_request_check_run (pr_id,head_sha,ordinal,name,status,conclusion,details_url,test_execution) SELECT id,head_sha,1,'backend','completed','success',$2,$3 FROM github_pull_request WHERE id=$1", pr, traceDetails, report)
}

func TestTraceabilityBoundaryQueryCount(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	f.create("admin", "Design", "design", nil, nil, traceTestModel())
	h, recorder := newRecordingSearchHandler(t)
	old := http.DefaultTransport
	http.DefaultTransport = migrationNoNetwork{t}
	t.Cleanup(func() { http.DefaultTransport = old })
	prs := map[string]string{}
	measure := func(n int) int {
		t.Helper()
		for len(prs) < n {
			issue := dbfx.Issue(t, "Update orders", testutil.Cols{"project_id": f.project})
			env.change(issue)
			pr, post := traceDelivery(t, &f, issue)
			prs[issue] = pr
			traceSuccess(t, pr, traceTestName)
			post("member", "primary_review", "").Want(201)
			post("admin", "qa", dbfx.Comment(t, issue, "Orders passed")).Want(201)
		}
		recorder.reset()
		var result struct{ Items []traceRow }
		testutil.Call(t, h.traceability, f.request("member", "GET", "/baseline/traceability", nil, nil)).Want(200).JSON(&result)
		i := slices.IndexFunc(result.Items, func(row traceRow) bool { return row.Key == "BR-1" })
		if i < 0 || result.Items[i].Current != traceability.Verified || len(result.Items[i].Bindings) != n {
			t.Fatal(result)
		}
		for _, b := range result.Items[i].Bindings {
			if b.Current != traceability.Verified || len(b.Patches) != 1 || b.Patches[0].ID != prs[b.IssueID] || len(b.Patches[0].TestEvidence) != 2 ||
				b.Patches[0].StaleModel || b.Patches[0].ModelRevision != 1 || b.Patches[0].Boundary != "passed" {
				t.Fatal(b)
			}
		}
		total := recorder.count("")
		versions, revisions := recorder.count("BoundaryClauseVersions"), recorder.count("BoundaryWikiRevisions")
		t.Logf("verified deliveries = %d, queries = %d (clause versions %d, Wiki revisions %d)", n, total, versions, revisions)
		if versions != 1 || revisions != 1 {
			t.Errorf("expected one query per boundary data set, got %d and %d", versions, revisions)
		}
		return total
	}
	if one, many := measure(1), measure(16); one != many {
		t.Fatalf("matrix queries grew from %d to %d", one, many)
	}
}

func TestTraceabilityBoundaryDeliveryScopes(t *testing.T) {
	target, source := newIssueBaselineTestEnv(t, false), newIssueBaselineTestEnv(t, true)
	f := source.f
	addProjectMemberRow(t, f.project, target.f.memberUser)
	addProjectMemberRow(t, f.project, f.adminUser)
	local := dbfx.Issue(t, "Local delivery", testutil.Cols{"project_id": target.f.project})
	target.change(local)
	linkMergedGitHubPRForTest(t, local, local)

	f.create("session", "Design", "design", nil, nil, traceModel)
	f.tryWrite("session", "design", map[string]any{"base_revision_number": 1,
		"content_markdown": strings.Replace(traceModel, "reads", "queries", 1), "draft_clause_keys": []string{"AR-1"}}).Want(200)
	model := issueBaselineTestEnv{f: f}
	dbfx.QueryRow(t, "SELECT clause_id,id FROM project_baseline_clause_version WHERE project_id=$1 AND version_state='draft'", f.project).Scan(&model.clause, &model.target)
	model.approve(map[string]any{"kind": "milestone", "milestone": "M1"})
	deliver := func(milestone int) string {
		id := dbfx.Issue(t, "Private delivery", testutil.Cols{"project_id": f.project})
		target.change(id)
		model.milestone(id, milestone)
		issueBaselineTestRequest(model, "member", "POST", id, issueBaselineTestBody(model, "verifies", "", model.target)).Want(200)
		traceDelivery(t, &f, id)
		return id
	}
	pending, effective := deliver(1), deliver(2)
	check := func(stalePending, staleEffective bool) {
		t.Helper()
		var result struct{ Items []traceRow }
		target.f.matrix("clause=BR-1").Want(200).JSON(&result)
		patches := map[string]clauses.Patch{}
		for _, b := range result.Items[0].Bindings {
			patches[b.IssueID] = b.Patches[0]
		}
		if len(patches) != 3 || patches[local].Boundary != "no_model" ||
			patches[pending].ModelRevision != 2 || patches[pending].StaleModel != stalePending ||
			patches[effective].ModelRevision != 1 || patches[effective].StaleModel != staleEffective {
			t.Fatal(patches)
		}
	}
	check(false, false)
	// In M1, verifying pending AR-1 takes precedence over following its effective version.
	issueBaselineTestRequest(model, "member", "POST", pending, issueBaselineTestBody(model, "follows", "", "")).Want(200)
	check(false, false)
	model.milestone(pending, 2)
	check(true, false)
	model.milestone(pending, 1)
	// Two eligible pages are ambiguous unless an applicable binding pins one.
	f.create("session", "Other", "other", nil, nil, strings.Replace(traceModel, "AR-1", "AR-2", 1))
	check(false, true)
	testutil.Call(t, testHandler.LabrastroPatchEngineering, f.request("session", "PATCH", "/engineering", map[string]any{"enabled": false}, nil)).Want(200)
	check(true, true)

	removeProjectMemberRow(t, f.project, target.f.memberUser)
	var result struct{ Items []traceRow }
	body := target.f.matrix("clause=BR-1").Want(200).JSON(&result).Text()
	if row := result.Items[0]; row.Restricted != 2 || len(row.Bindings) != 1 || row.Bindings[0].IssueID != local ||
		strings.Contains(body, pending) || strings.Contains(body, effective) || strings.Contains(body, f.project) {
		t.Fatal(body)
	}
}

func TestTraceabilityBoundaryHistoricalCandidate(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	cols := testutil.Cols{"project_id": f.project}
	pinned, other := dbfx.Issue(t, "Pinned", cols), dbfx.Issue(t, "Outside scope", cols)
	// Only the pending revision has fences. It is neither effective nor the
	// latest draft, so only the named issue should see a model.
	f.tryWrite("admin", "rules", map[string]any{"base_revision_number": 3,
		"content_markdown": strings.Replace(traceModel, "AR-1", "BR-1", 1), "draft_clause_keys": []string{"BR-1"}}).Want(200)
	env.basis = env.target
	dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND version_state='draft'", env.clause).Scan(&env.target)
	env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{pinned}})
	env.change(pinned)
	env.change(other)
	f.fullWrite("admin", "rules", 4, "## [BR-1] One\nLater draft")
	traceDelivery(t, &f, pinned)
	linkMergedGitHubPRForTest(t, other, other)
	var result struct{ Items []traceRow }
	f.matrix("clause=BR-1").Want(200).JSON(&result)
	if len(result.Items) != 1 || len(result.Items[0].Bindings) != 2 {
		t.Fatal(result)
	}
	for _, b := range result.Items[0].Bindings {
		p := b.Patches[0]
		if p.StaleModel || b.IssueID == pinned && p.ModelRevision != 4 || b.IssueID == other && p.Boundary != "no_model" {
			t.Fatal(b)
		}
	}
}

func TestTraceabilityCompletedActivation(t *testing.T) {
	env := newClauseDraft(t)
	f := env.f
	f.create("admin", "Design", "design", nil, nil, traceModel)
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
	pr, post := traceDelivery(t, &f, issue)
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
	// Reports predating migration 9106 have no recorded list of changed paths.
	dbfx.Exec(t, "UPDATE github_pull_request SET changed_files=1 WHERE id=$1", pr)
	dbfx.Exec(t, "UPDATE issue_pr_boundary_check SET input_sha256=DEFAULT, changed_paths=DEFAULT WHERE id=$1", checkID)
	if got := f.boundaryReport(issue); got.ID.String() != checkID || got.Status != "passed" {
		t.Error("lost completed issue report", got)
	}
	if p := read("BR-1", traceability.Verified).Patches[0]; p.CheckID != checkID || p.Boundary != "passed" {
		t.Fatal("lost historical matrix evidence", p)
	}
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
	resolveCommentHTTP(t, comment)
	resolveCommentHTTP(t, dbfx.Comment(t, issue, "Answer", testutil.Cols{"parent_id": comment}))
	read(traceability.Verified)
	dbfx.Exec(t, "UPDATE comment SET content='Changed', revision=revision+1 WHERE id=$1", comment)
	read(traceability.NeedsConfirmation)
	dbfx.Exec(t, "UPDATE comment SET content='TestCheckout passed', revision=revision+1 WHERE id=$1", comment)
	pinCommentCall(t, testHandler, "POST", comment).Want(200)
	if b = read(traceability.NeedsConfirmation); b.Cells.Tests == traceability.Verified {
		t.Fatal(b)
	}
	var list verdictList
	testutil.Call(t, testHandler.reviewVerdicts, f.request("member", "GET", "/verdicts", nil, map[string]string{"id": issue})).Want(200).JSON(&list)
	if !slices.Equal(list.Items[0].EvidenceRefs, b.Verdicts[0].Evidence) || !slices.ContainsFunc(list.Items[0].EvidenceRefs, func(e clauses.Evidence) bool {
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

// Isolate the test decision when a new model revision invalidates the boundary check.
func newTraceTestGate(t *testing.T) issueBaselineTestEnv {
	t.Helper()
	env := newIssueBaselineTestEnv(t, false)
	policy := map[string]any{"release_gate_mode": "enforce", "require_tests": true, "require_review": false, "require_qa": false, "require_boundary": false}
	testutil.Call(t, testHandler.releasePolicy, env.f.request("admin", "PATCH", "/engineering/release-policy", policy, nil)).Want(200)
	return env
}

func (f baselineWikiFixture) testEvidence(issue string, status int) []clauses.TestEvidence {
	f.t.Helper()
	var result releasegate.Result
	body := f.checkRelease(issue, map[string]any{"target_status": "done"}).Want(status).JSON(&result).Text()
	if (status == 409) != strings.Contains(body, "tests_missing") || len(result.Patches) != 1 {
		f.t.Fatal(body)
	}
	return result.Patches[0].TestEvidence
}

func TestTraceabilityClauseTestBindings(t *testing.T) {
	env := newTraceTestGate(t)
	f := env.f
	f.create("admin", "Art", "art-page", nil, nil, "## [BR-2] Art diagnostics leave selection unchanged")
	art := issueBaselineTestEnv{f: f}
	dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause WHERE project_id=$1 AND clause_key='BR-2'", f.project).Scan(&art.clause)

	// Identical test names in different packages. Declaration order has no significance.
	const motion = "api/motion_test.go::TestSelection"
	const diagnostics = "art/diagnostics_test.go::TestSelection"
	model := func(second string) string {
		fields := `path 'api' clauses ['BR-1','art-page#BR-2'] test ['` + diagnostics + `','` + motion + `']
			testBindings ['["art-page#BR-2","` + second + `"]','["rules#BR-1","` + motion + `"]','["BR-1","` + motion + `"]']`
		return strings.Replace(traceModel, "path 'api'", fields, 1)
	}
	f.create("admin", "Design", "design", nil, nil, model(diagnostics))
	issue := dbfx.Issue(t, "Check circle occlusion during motion", testutil.Cols{"project_id": f.project})
	env.change(issue)
	issueBaselineTestRequest(art, "member", "POST", issue, issueBaselineTestBody(art, "verifies", "", "")).Want(200)
	pr, _ := traceDelivery(t, &f, issue)
	check := func(status int) []clauses.TestEvidence {
		t.Helper()
		evidence := f.testEvidence(issue, status)
		if len(evidence) != 2 || evidence[0].ClauseID == evidence[1].ClauseID {
			t.Fatal(evidence)
		}
		return evidence
	}
	traceSuccess(t, pr, motion)
	gate := check(409)
	preview := func(page, key string) traceability.ImpactPreviewResult {
		t.Helper()
		var got traceability.ImpactPreviewResult
		f.preview(map[string]any{"page_slug": page, "section": key}).Want(200).JSON(&got)
		return got
	}
	if got := preview("rules", "BR-1"); len(got.Tests) != 1 || got.Tests[0].Entry != motion ||
		!slices.Equal(got.Tests[0].Path, []string{"rules#BR-1", "design#api"}) {
		t.Fatal(got.Tests)
	}
	rowFor := func(query string) traceRow {
		t.Helper()
		var matrix struct{ Items []traceRow }
		f.matrix(query).Want(200).JSON(&matrix)
		return matrix.Items[0]
	}
	for key, want := range map[string]string{"BR-1": motion, "BR-2": diagnostics} {
		row := rowFor("clause=" + key + "&component=api")
		b := row.Bindings[0]
		e := b.Patches[0].TestEvidence
		c := row.Components[0]
		if !slices.Equal(c.Tests, []string{want}) || len(c.TestBindings) != 1 || c.TestBindings[0].ClauseID != row.ClauseID {
			t.Fatal(key, c)
		}
		if len(e) != 1 || e[0].Test != want || e[0].ClauseID != row.ClauseID ||
			!slices.ContainsFunc(gate, func(g clauses.TestEvidence) bool { return reflect.DeepEqual(g, e[0]) }) {
			t.Fatal(key, e, gate)
		}
		if e[0].Accepted != (want == motion) || (b.Cells.Tests == traceability.Verified) != e[0].Accepted || (want == diagnostics && e[0].Reason != "case_not_run") {
			t.Fatal(key, b.Cells, e)
		}
	}

	// Renaming the page breaks the qualified reference without changing
	// the contract or the run. The gap belongs to the model alone.
	f.tryPatch("admin", "art-page", map[string]any{"base_revision_number": 1, "slug": "art-next"}).Want(200)
	renamed := check(409)
	if !slices.ContainsFunc(renamed, func(e clauses.TestEvidence) bool {
		return e.ClauseID == "" && e.ClauseRef == "art-page#BR-2" && e.Reason == "unresolved_test_clause" &&
			e.Test == diagnostics && e.Recovery != "" && !e.Accepted && e.CheckRun == nil
	}) || !slices.ContainsFunc(renamed, func(e clauses.TestEvidence) bool { return e.ClauseID == env.clause && e.Accepted }) {
		t.Fatal(renamed)
	}
	verified := rowFor("clause=BR-1&issue=" + issue).Bindings[0]
	if e := verified.Patches[0].TestEvidence; verified.Cells.Tests != traceability.Verified || len(e) != 1 || !e[0].Accepted || e[0].Test != motion {
		t.Fatal(verified.Cells, e)
	}
	unmapped := rowFor("clause=BR-2&issue=" + issue).Bindings[0]
	if e := unmapped.Patches[0].TestEvidence; unmapped.Cells.Tests != traceability.Unverified || len(e) != 0 {
		t.Fatal(unmapped.Cells, e)
	}
	if got := preview("rules", "BR-1"); len(got.Tests) != 1 || got.Tests[0].Entry != motion || len(got.Implementations[0].TestBindings) != 1 {
		t.Fatal(got)
	}
	if got := preview("art-next", "BR-2"); len(got.Tests) != 0 || len(got.Implementations) != 0 {
		t.Fatal(got)
	}
	f.tryPatch("admin", "art-next", map[string]any{"base_revision_number": 2, "slug": "art-page"}).Want(200)
	if restored := check(409); !reflect.DeepEqual(restored, gate) {
		t.Fatal(restored, gate)
	}

	// Only the catalog changes. An alias collision must keep the obligation
	// visible without invalidating the independently verified motion test.
	f.create("admin", "Collision", "collision", nil, nil, "## [art-page#BR-2] Another active clause")
	gate = check(409)
	if item := f.component("kind=clause&query=" + art.clause); item.FQN != "api" || !slices.Equal(item.Tests, []string{diagnostics, motion}) {
		t.Fatal(item)
	}
	binding := rowFor("clause=BR-2&component=api").Bindings[0]
	gap := binding.Patches[0].TestEvidence
	if binding.Cells.Tests != traceability.Unverified || len(gap) != 1 || gap[0].ClauseID != art.clause ||
		gap[0].Reason != "unresolved_test_clause" || gap[0].Test != diagnostics || gap[0].Recovery == "" ||
		!slices.ContainsFunc(gate, func(e clauses.TestEvidence) bool { return reflect.DeepEqual(e, gap[0]) }) ||
		!slices.ContainsFunc(gate, func(e clauses.TestEvidence) bool { return e.ClauseID == env.clause && e.Accepted }) {
		t.Fatal(binding.Cells, gap, gate)
	}
	if got := preview("art-page", "BR-2"); len(got.Tests) != 0 || len(got.Implementations) != 1 ||
		len(got.Implementations[0].TestBindings) != 1 || got.Implementations[0].TestBindings[0].Reason != gap[0].Reason {
		t.Fatal(got.Tests, got.Implementations)
	}
	if pins, err := snapshotTestPins(t.Context(), testHandler.Queries, parseUUID(testWorkspaceID), parseUUID(pr)); err != nil ||
		len(pins) != 1 || pins[0].Clause != env.clause {
		t.Fatal(pins, err)
	}
	f.fullWrite("admin", "collision", 1, "Removed")

	var report clauses.TestRun
	dbfx.QueryRow(t, "SELECT test_execution FROM github_pull_request_check_run WHERE pr_id=$1", pr).Scan(&report)
	if len(report.Pins) != 2 {
		t.Fatal("expected two distinct pairs before execution", report.Pins)
	}
	second := report.Cases[0]
	second.Test, second.CaseID = diagnostics, "shop/art::TestSelection"
	report.Cases = append(report.Cases, second)
	dbfx.Exec(t, "UPDATE github_pull_request_check_run SET test_execution=$2 WHERE pr_id=$1", pr, report)
	check(200)

	f.fullWrite("admin", "design", 1, model(motion))
	if old := f.component("query=api&page=design&revision=1"); !slices.Equal(old.Tests, []string{diagnostics, motion}) || len(old.TestBindings) != 2 {
		t.Fatal(old)
	}
	for _, e := range check(409) {
		if e.Reason != "missing_or_stale_scope" {
			t.Fatal("reused an old mapping", e)
		}
	}
	dbfx.Exec(t, "DELETE FROM github_pull_request_check_run WHERE pr_id=$1", pr)
	traceSuccess(t, pr, motion)
	for _, e := range check(200) {
		if !e.Accepted || e.Execution.Pin.Clause != e.ClauseID || e.Execution.Test != motion {
			t.Fatal(e)
		}
	}
	// Older records could contain the same pairs via a Cartesian product.
	dbfx.QueryRow(t, "SELECT test_execution FROM github_pull_request_check_run WHERE pr_id=$1", pr).Scan(&report)
	for i := range report.Pins {
		report.Pins[i].Explicit = false
	}
	dbfx.Exec(t, "UPDATE github_pull_request_check_run SET test_execution=$2 WHERE pr_id=$1", pr, report)
	for _, e := range check(409) {
		if e.Accepted || e.Reason != "missing_or_stale_scope" {
			t.Fatal("promoted a legacy pin", e)
		}
	}
}

func TestTraceabilityRequiredTestSet(t *testing.T) {
	env := newTraceTestGate(t)
	f := env.f
	f.create("admin", "Other", "other", nil, nil, "## [BR-2] Other rule\n## [BR-3] Documentation")
	const dataTest = `test 'api/orders_test.go::TestWindow' testBindings '["BR-3","api/orders_test.go::TestWindow"]'`
	model := strings.Replace(traceTestModel(), "path 'db'", "path 'db' "+dataTest, 1)
	f.create("admin", "Design", "design", nil, nil, model)
	issue := dbfx.Issue(t, "Verify the refund window", testutil.Cols{"project_id": f.project})
	env.change(issue)
	plain := issueBaselineTestEnv{f: f}
	dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause WHERE project_id=$1 AND clause_key='BR-3'", f.project).Scan(&plain.clause)
	issueBaselineTestRequest(plain, "member", "POST", issue, issueBaselineTestBody(plain, "follows", "", "")).Want(200)
	pr, _ := traceDelivery(t, &f, issue)
	// A pair alone identifies the affected rule but cannot authorize a pin.
	traceSuccess(t, pr, traceTestName)
	if evidence := f.testEvidence(issue, 409); len(evidence) != 2 || !slices.ContainsFunc(evidence, func(e clauses.TestEvidence) bool {
		return e.ClauseID == plain.clause && e.Component == "data" && e.Reason == "unresolved_test_clause" && e.Recovery != ""
	}) {
		t.Fatal(evidence)
	}
	// Adding the declaration still leaves one implicit use of the same test.
	f.fullWrite("admin", "design", 1, strings.Replace(model, dataTest, "clause 'BR-3' "+dataTest, 1))
	if e := f.testEvidence(issue, 409); len(e) != 2 || e[0].Reason != "ambiguous_test" || e[1].Reason != "ambiguous_test" {
		t.Fatal(e)
	}
	// A separate component with a dangling single-clause shorthand must
	// block release even though the other component's test passed.
	dbfx.Exec(t, "DELETE FROM github_pull_request_check_run WHERE pr_id=$1", pr)
	f.fullWrite("admin", "design", 2, strings.Replace(traceTestModel(), "path 'db'", "path 'db' clause '#BR-3' test 'db/limits.go::TestLimit'", 1))
	if item := f.component("kind=clause&query=design%23BR-3"); item.FQN != "data" || len(item.TestBindings) != 1 || item.TestBindings[0].ClauseRef != "#BR-3" {
		t.Fatal(item)
	}
	traceSuccess(t, pr, traceTestName)
	if e := f.testEvidence(issue, 409); len(e) != 2 || !slices.ContainsFunc(e, func(e clauses.TestEvidence) bool {
		return e.ClauseID == "" && e.ClauseRef == "#BR-3" && e.Component == "data" && e.Test == "db/limits.go::TestLimit" &&
			e.Reason == "unresolved_test_clause" && e.Recovery != ""
	}) {
		t.Fatal(e)
	}

	const pair = `'["BR-1","api/orders_test.go::TestWindow"]'`
	const second = `'["BR-1","api/orders_test.go::TestLimit"]'`
	const typo = `'["BR-1-typo","api/extra_test.go::TestExtra"]'`
	const shared = `clauses ['BR-1','other#BR-3'] testBindings [` + pair + `,'["BR-3","api/orders_test.go::TestWindow"]'`
	type gap struct{ clause, reason, test string }
	missing := gap{env.clause, "missing_test_binding", ""}
	unrun := gap{env.clause, "case_not_run", "api/orders_test.go::TestLimit"}
	invalid := gap{"", "invalid_test_binding", ""}
	unknown := gap{"", "unresolved_test_clause", "api/extra_test.go::TestExtra"}
	for i, tc := range []struct {
		declaration string
		pins        int
		gaps        []gap
	}{
		{"clauses ['BR-1','BR-2']", 0, []gap{missing}}, // Only BR-1 is targeted.
		{"clause 'BR-1' testBindings ''", 0, []gap{invalid, missing}},
		{`clause 'BR-1' testBindings '["BR-1"]'`, 0, []gap{{env.clause, "invalid_test_binding", ""}}},
		{`clause 'BR-1' testBindings '["BR-2","api/orders_test.go::TestWindow"]'`, 0, []gap{missing}},
		{"clause 'BR-1' testBindings [" + pair + `,'["BR-2","api/orders_test.go::TestWindow"]']`, 1, nil},
		{"clause 'BR-1' testBindings [" + pair + ",' ']", 1, []gap{invalid}},
		{"clause 'BR-1' testBindings [" + pair + "," + typo + "]", 1, []gap{unknown}},
		{shared + "]", 2, nil},
		{shared + ",' ']", 2, []gap{invalid}},
		{shared + `,'["BR-1","api/extra_test.go::TestExtra"']`, 2, []gap{invalid}},
		{shared + `,'["","api/extra_test.go::TestExtra"]']`, 2, []gap{{"", "invalid_test_binding", "api/extra_test.go::TestExtra"}}},
		{shared + "," + typo + "]", 2, []gap{unknown}},
		{"clause 'BR-1' testBindings [" + pair + "," + second + "]", 1, []gap{{env.clause, "undeclared_test_entry", "api/orders_test.go::TestLimit"}}},
		{"clause 'BR-1' test 'api/orders_test.go::TestLimit' testBindings [" + pair + "," + second + "]", 2, []gap{unrun}},
		{"clause 'BR-1' test 'api/orders_test.go::TestLimit'", 2, []gap{unrun}},
		{"clauses ['BR-1','BR-2'] testBindings " + pair, 1, nil},
	} {
		model := strings.Replace(traceTestModel(), "clause 'rules#BR-1'", tc.declaration, 1)
		f.fullWrite("admin", "design", int32(i+3), model)
		pins, err := snapshotTestPins(t.Context(), testHandler.Queries, parseUUID(testWorkspaceID), parseUUID(pr))
		if err != nil || len(pins) != tc.pins {
			t.Fatal(tc, pins, err)
		}
		dbfx.Exec(t, "DELETE FROM github_pull_request_check_run WHERE pr_id=$1", pr)
		if tc.pins != 0 {
			traceSuccess(t, pr, traceTestName)
		}
		status := 200
		if len(tc.gaps) > 0 {
			status = 409
		}
		evidence := f.testEvidence(issue, status)
		var got []gap
		for _, e := range evidence {
			if e.Accepted {
				continue
			}
			if e.Recovery == "" {
				t.Fatal(tc, e)
			}
			got = append(got, gap{e.ClauseID, e.Reason, e.Test})
		}
		if !slices.Equal(got, tc.gaps) {
			t.Fatal(tc, got, evidence)
		}
		for _, pin := range pins {
			if !slices.ContainsFunc(evidence, func(e clauses.TestEvidence) bool {
				return e.ClauseID == pin.Clause && e.Test == pin.Test && e.Accepted == (pin.Test == traceTestName)
			}) {
				t.Fatal(tc, pin, evidence)
			}
		}
	}
}

func TestTraceabilityReleaseTestSources(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	f.setRelease("enforce")
	f.create("admin", "Design", "design", nil, nil, traceTestModel())
	id := dbfx.Issue(t, "Verify the refund window", testutil.Cols{"project_id": f.project})
	env.change(id)
	pr, post := traceDelivery(t, &f, id)
	dbfx.Exec(t, "UPDATE github_pull_request SET checks_rollup_state='SUCCESS',snapshot_head_sha=head_sha,snapshot_fetched_at=now() WHERE id=$1", pr)
	comment := dbfx.Comment(t, id, "Delivery notes")
	post("member", "primary_review", "", comment).Want(201)
	post("admin", "qa", "").Want(201)
	check := func(state traceability.State, status int) []clauses.TestEvidence {
		t.Helper()
		var matrix struct{ Items []traceRow }
		body := f.matrix("clause=BR-1").Want(200).JSON(&matrix).Text()
		b := matrix.Items[0].Bindings[0]
		if b.Current != state || b.Cells.Tests != state {
			t.Fatal(body)
		}
		var gate releasegate.Result
		res := f.checkRelease(id, map[string]any{"target_status": "done"}).Want(status).JSON(&gate).Text()
		p := b.Patches[0]
		if len(gate.Patches) != 1 || gate.Patches[0].Digest != p.Digest || !reflect.DeepEqual(gate.Patches[0].TestEvidence, p.TestEvidence) || (status == 409) != strings.Contains(res, "tests_missing") {
			t.Fatal(res, body)
		}
		return p.TestEvidence
	}
	if e := check(traceability.Unverified, 409); len(e) != 2 || e[1].Reason != "missing_execution" || e[0].Source != "reference" || e[0].ID != comment || e[0].Accepted {
		t.Fatal(e)
	}
	traceSuccess(t, pr, traceTestName)
	dbfx.Exec(t, "UPDATE github_pull_request SET installation_id=0 WHERE id=$1", pr)
	check(traceability.Unverified, 409)
	dbfx.Exec(t, "UPDATE github_pull_request SET installation_id=1,state='open',snapshot_fetched_at=now()-interval '1 day' WHERE id=$1", pr)
	check(traceability.Unverified, 409)
	dbfx.Exec(t, "UPDATE github_pull_request SET snapshot_fetched_at=now() WHERE id=$1", pr)
	e := check(traceability.Verified, 200)
	if len(e) != 2 || !e[1].Accepted || e[1].Source != "ci" || e[1].ClauseID != env.clause || e[1].Component != "api" || e[1].Test != traceTestName || e[1].Execution == nil || e[1].Execution.CaseID != "shop/api::TestWindow" || e[1].DetailsURL != traceDetails {
		t.Fatal(e)
	}
	var qa verdictItem
	post("admin", "qa", comment).Want(201).JSON(&qa)
	resolveCommentHTTP(t, comment)
	pinCommentCall(t, testHandler, "POST", comment).Want(200)
	pinCommentCall(t, testHandler, "DELETE", comment).Want(200)
	e = check(traceability.Verified, 200)
	if len(e) != 3 || e[1].Source != "review_attested" || !e[1].Accepted || e[1].VerdictID != qa.ID.String() || e[1].ActorID != qa.ActorID.String() || e[1].Revision != 1 {
		t.Fatal(e)
	}
	dbfx.Exec(t, "UPDATE comment SET revision=revision+1 WHERE id=$1", comment)
	if e = check(traceability.NeedsConfirmation, 409); !e[1].Unavailable || e[1].Accepted {
		t.Fatal(e)
	}
	dbfx.Exec(t, "DELETE FROM github_pull_request_check_run WHERE pr_id=$1", pr)
	post("admin", "qa", "").Want(201)
	check(traceability.NeedsConfirmation, 409)
	var history []releasegate.Result
	dbfx.Exec(t, "UPDATE project_engineering_release_audit SET test_evidence=NULL WHERE issue_id=$1 AND operation='check_done' AND id=(SELECT id FROM project_engineering_release_audit WHERE issue_id=$1 ORDER BY created_at LIMIT 1)", id)
	testutil.Call(t, testHandler.releaseCheck, f.request("session", "GET", "/release-check?history=true", nil, map[string]string{"id": id})).Want(200).JSON(&history)
	if len(history[len(history)-1].Patches) != 0 {
		t.Fatal("legacy decision inferred a source")
	}
	old := history[2].Patches[0]
	if old.Targets[0].Version != env.target || old.TestEvidence[2].Execution == nil || old.TestEvidence[2].DetailsURL != traceDetails || old.TestEvidence[1].Unavailable || !old.TestEvidence[1].Accepted {
		t.Fatal(history)
	}
}

func TestReleaseTestModelScope(t *testing.T) {
	delivery, target := newTraceTestGate(t), newIssueBaselineTestEnv(t, false)
	f := delivery.f
	f.create("admin", "Design", "design", nil, nil, strings.Replace(traceTestModel(), "rules#BR-1", "old-page#BR-99", 1))
	target.f.create("admin", "Design", "design", nil, nil, traceTestModel())
	id := dbfx.Issue(t, "Cross-project delivery", testutil.Cols{"project_id": f.project})
	target.change(id)
	pr, _ := traceDelivery(t, &f, id)
	traceSuccess(t, pr, traceTestName)
	if e := f.testEvidence(id, 200); len(e) != 1 || !e[0].Accepted || e[0].ClauseID != target.clause {
		t.Fatal(e)
	}

	// Once both projects have targets, retain both model gaps in selection order.
	delivery.change(id)
	target.f.fullWrite("admin", "design", 1, strings.Replace(traceTestModel(), "rules#BR-1", "other#BR-77", 1))
	if e := f.testEvidence(id, 409); len(e) != 2 || e[0].ClauseRef != "old-page#BR-99" || e[1].ClauseRef != "other#BR-77" {
		t.Fatal(e)
	}
}

func TestReleaseEvidenceAccess(t *testing.T) {
	source, target := newBaselineWikiFixture(t), newIssueBaselineTestEnv(t, true)
	source.enable()
	target.f.create("session", "Design", "design", nil, nil, traceTestModel())
	addProjectMemberRow(t, target.f.project, source.memberUser)
	id := dbfx.Issue(t, "Delivery", testutil.Cols{"project_id": source.project})
	target.change(id)
	pr, post := traceDelivery(t, &source, id)
	traceSuccess(t, pr, traceTestName)
	result := source.checkRelease(id, map[string]any{"target_status": "done"}).Want(200).Text()
	if strings.Contains(result, "tests_missing") || !strings.Contains(result, "review_missing") || !strings.Contains(result, "qa_missing") {
		t.Fatal(result)
	}
	comment := dbfx.Comment(t, id, "Results")
	post("member", "primary_review", comment).Want(201)
	source.checkRelease(id, map[string]any{"target_status": "done"}).Want(200)
	history := func() string {
		return testutil.Call(t, testHandler.releaseCheck, source.request("member", "GET", "/release-check?history=true", nil, map[string]string{"id": id})).Want(200).Text()
	}
	if body := history(); !strings.Contains(body, comment) || !strings.Contains(body, target.target) || !strings.Contains(body, traceDetails) {
		t.Fatal(body)
	}
	removeProjectMemberRow(t, target.f.project, source.memberUser)
	if body := history(); strings.Contains(body, "patches") || strings.Contains(body, comment) || strings.Contains(body, target.target) {
		t.Fatal(body)
	}
}

func TestEngineeringSharedPR(t *testing.T) {
	a, b := newIssueBaselineTestEnv(t, false), newIssueBaselineTestEnv(t, false)
	one := dbfx.Issue(t, "First", testutil.Cols{"project_id": a.f.project})
	two := dbfx.Issue(t, "Second", testutil.Cols{"project_id": b.f.project})
	a.change(one)
	b.change(two)
	pr, _ := traceDelivery(t, &a.f, one)
	dbfx.Exec(t, "INSERT INTO issue_pull_request(issue_id,pull_request_id) VALUES($1,$2)", two, pr)
	dbfx.Cleanup(t, "DELETE FROM issue_pull_request WHERE issue_id=$1", two)
	row, err := testHandler.Queries.GetGitHubPullRequestByID(t.Context(), parseUUID(pr))
	if err != nil {
		t.Fatal(err)
	}
	check := func(want ...string) {
		t.Helper()
		for _, scope := range []db.EngineeringPRIssuesParams{{PrID: row.ID}, {InstallationID: row.InstallationID, RepoOwner: row.RepoOwner, RepoName: row.RepoName, PrNumber: row.PrNumber}} {
			ids, err := testHandler.Queries.EngineeringPRIssues(t.Context(), scope)
			if err != nil || len(ids) != len(want) {
				t.Fatal(ids, err)
			}
			for _, id := range ids {
				if !slices.Contains(want, id.String()) {
					t.Fatal(id)
				}
			}
		}
	}
	check(one, two)
	a.f.disable()
	check(two)
	b.f.disable()
	check()
	a.f.enable()
	check(one)
}

func qaRecheckRequest(f baselineWikiFixture, issue, pr string, paths ...string) map[string]any {
	f.t.Helper()
	info, _ := readContractContext(f, issue, "member")
	return map[string]any{"stage_kind": "qa", "verdict": "blocked", "request_recheck": true, "summary": "Verify the listed paths",
		"pull_request_id": pr, "head_sha": strings.Repeat("a", 40), "base_sha": strings.Repeat("b", 40),
		"reviewed_paths": paths, "contract_snapshot_sha256": info.Preview.SnapshotSHA256}
}

func TestTraceabilityRestrictedQARecheck(t *testing.T) {
	source, target := newIssueBaselineTestEnv(t, false), newIssueBaselineTestEnv(t, true)
	f := source.f
	issue := dbfx.Issue(t, "Shared checkout", testutil.Cols{"project_id": f.project})
	source.change(issue)
	pr, post := traceDelivery(t, &f, issue)
	other, otherPost := traceRepoDelivery(t, &f, issue, issue+"-other")
	f.setRelease("enforce")
	post("admin", "primary_review", "").Want(201)
	post("member", "qa", dbfx.Comment(t, issue, "Checkout passed")).Want(201)
	otherPost("admin", "primary_review", "").Want(201)
	otherPost("member", "qa", dbfx.Comment(t, issue, "Other tests passed")).Want(201)
	args := map[string]string{"id": issue}
	check := func(query string) *testutil.Response {
		t.Helper()
		return testutil.Call(t, testHandler.releaseCheck, f.request("member", "GET", "/release-check?"+query, nil, args))
	}
	merge := "expected_head_sha=" + strings.Repeat("a", 40) + "&pull_request_id="
	check("target_status=done").Want(200)

	// Only the recheck cites the private project. Restore the original
	// contract before revoking access so all other evidence stays valid.
	addProjectMemberRow(t, target.f.project, f.memberUser)
	var cross struct{ ID string }
	issueBaselineTestRequest(source, "member", "POST", issue, issueBaselineTestBody(target, "verifies", "", target.target)).Want(200).JSON(&cross)
	body := qaRecheckRequest(f, issue, pr, "api/orders.go")
	var request verdictItem
	testutil.Call(t, testHandler.reviewVerdicts, f.request("session", "POST", "/verdicts", body, args)).Want(201).JSON(&request)
	unbind := f.request("member", "DELETE", "/baseline-bindings", nil, map[string]string{"id": issue, "bindingId": cross.ID})
	testutil.Call(t, testHandler.LabrastroIssueBaselineBindings, unbind).Want(204)
	preflight := f.checkRelease(issue, map[string]any{"pull_request_id": pr, "expected_head_sha": body["head_sha"]}).Want(409).Text()
	if !strings.Contains(preflight, "--recheck-of "+request.ID.String()) {
		t.Fatal(preflight)
	}
	removeProjectMemberRow(t, target.f.project, f.memberUser)
	history := check("history=true").Want(200).Text()
	if !strings.Contains(history, "qa_recheck_required") || strings.Contains(history, request.ID.String()) {
		t.Errorf("release history disclosed the request or lost the rejection: %s", history)
	}
	check("target_status=qa").Want(200)
	check(merge + other).Want(200)
	check("target_status=done").Want(409)
	blocked := check(merge + pr).Want(409).Text()
	if !strings.Contains(blocked, "contract_unavailable") || strings.Contains(blocked, request.ID.String()) || strings.Contains(blocked, target.clause) {
		t.Fatal(blocked)
	}
	dbfx.Exec(t, "UPDATE github_pull_request SET state='closed' WHERE id=$1", pr)
	check("target_status=done").Want(200)
	dbfx.Exec(t, "UPDATE github_pull_request SET state='open' WHERE id=$1", pr)
	dbfx.Exec(t, "DELETE FROM issue_pull_request WHERE issue_id=$1 AND pull_request_id=$2", issue, pr)
	check("target_status=done").Want(200)
	dbfx.Exec(t, "INSERT INTO issue_pull_request(issue_id,pull_request_id) VALUES($1,$2)", issue, pr)
	body = qaRecheckRequest(f, issue, pr, "api/orders.go")
	body["request_recheck"], body["verdict"], body["recheck_of"] = false, "approved", request.ID
	answer := func() *testutil.Response {
		return testutil.Call(t, testHandler.reviewVerdicts, f.request("member", "POST", "/verdicts", body, args))
	}
	wantBaselineWikiCode(t, answer(), 422, "invalid_qa_recheck_scope")
	addProjectMemberRow(t, target.f.project, f.memberUser)
	if !strings.Contains(check(merge+pr).Want(409).Text(), "qa_recheck_required") {
		t.Fatal("restoring access cleared a pending request")
	}
	var approved verdictItem
	answer().Want(201).JSON(&approved)
	removeProjectMemberRow(t, target.f.project, f.memberUser)
	// The answer belongs to the restored contract. Its link to the private
	// request is visible only to readers who can see that request.
	for _, actor := range []string{"member", "session"} {
		var list verdictList
		var matrix struct{ Items []traceRow }
		verdicts := testutil.Call(t, testHandler.reviewVerdicts, f.request(actor, "GET", "/verdicts", nil, args)).Want(200).JSON(&list)
		trace := testutil.Call(t, testHandler.traceability, f.request(actor, "GET", "/baseline/traceability?issue="+issue, nil, nil)).Want(200).JSON(&matrix)
		want := request.ID.String()
		if actor == "member" {
			if list.Restricted != 1 || strings.Contains(verdicts.Text(), want) || strings.Contains(trace.Text(), want) {
				t.Fatal("restricted request exposed")
			}
			want = ""
		}
		v, cell := list.Items[0], matrix.Items[0].Bindings[0].Verdicts[0]
		if v.HiddenRequest != (actor == "member") || !v.decision().IsRecheck() {
			t.Errorf("%s: lost scoped QA status or misreported request visibility", actor)
		}
		if v.ID != approved.ID || cell.ID != approved.ID.String() || v.QA.RecheckOf != want || cell.RecheckID != want {
			t.Errorf("%s: wrong answer or request link in verdicts or traceability", actor)
		}
	}
	check("target_status=done").Want(200)
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha='new' WHERE id=$1", pr)
	if stale := check("target_status=done").Want(409).Text(); !strings.Contains(stale, "qa_recheck_required") || strings.Contains(stale, request.ID.String()) {
		t.Fatal(stale)
	}

	// Project cleanup can remove the original request without deleting the
	// answer on the current contract.
	err := testHandler.Queries.DeleteReviewVerdictsForProject(t.Context(), db.DeleteReviewVerdictsForProjectParams{
		WorkspaceID: parseUUID(testWorkspaceID), ProjectID: parseUUID(target.f.project),
	})
	if err != nil {
		t.Fatal(err)
	}
	after := testutil.Call(t, testHandler.reviewVerdicts, f.request("session", "GET", "/verdicts", nil, args)).Want(200).Text()
	if strings.Contains(after, request.ID.String()) || !strings.Contains(after, approved.ID.String()) {
		t.Fatal("answer exposed an unavailable request after cleanup")
	}
}

func TestTraceabilityScopedQARecheck(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	createTestCustomStatus(t, "qa", "started")
	issue := dbfx.Issue(t, "Recheck rendering", testutil.Cols{"project_id": f.project})
	env.change(issue)
	pr, post := traceDelivery(t, &f, issue)
	f.setRelease("enforce")
	post("member", "primary_review", "").Want(201)
	passed := dbfx.Comment(t, issue, "Tests passed")
	post("admin", "qa", passed).Want(201)
	paths := []string{"render/view.go", "render/mask.go"}
	body := qaRecheckRequest(f, issue, pr, paths...)
	record := func(actor string) *testutil.Response {
		return testutil.Call(t, testHandler.reviewVerdicts, f.request(actor, "POST", "/verdicts", body, map[string]string{"id": issue}))
	}
	check := func(status int) {
		t.Helper()
		resp := f.checkRelease(issue, map[string]any{"target_status": "done"}).Want(status).Text()
		var got struct{ Items []traceRow }
		f.matrix("issue=" + issue).Want(200).JSON(&got)
		cells := got.Items[0].Bindings[0].Cells
		if strings.Contains(resp, "qa_recheck_required") != (status == 409) || (cells.QA == traceability.Verified) != (status == 200) || cells.Tests != traceability.Verified {
			t.Fatal(cells, resp)
		}
	}
	check(200)
	record("member").Want(403)
	body["summary"] = " "
	wantBaselineWikiCode(t, record("admin"), 422, "invalid_qa_recheck")
	body["summary"], body["stage_kind"] = "Check occlusion", "primary_review"
	wantBaselineWikiCode(t, record("admin"), 422, "invalid_qa_recheck")
	body["stage_kind"], body["verdict"] = "qa", "approved"
	wantBaselineWikiCode(t, record("admin"), 422, "invalid_qa_recheck")
	body["verdict"], body["decision_reason"] = "blocked", "Acting for the project"
	wantBaselineWikiCode(t, record("admin"), 400, "invalid_request")
	delete(body, "decision_reason")
	// A project decision-maker can ask the assigned reviewer to recheck,
	// but cannot sign the approval on their behalf.
	wf := createTestWorkflow(t, "Recheck "+workflowTestSuffix(), "in_progress", "qa")
	setProjectWorkflow(t, f.project, map[string]any{"workflow_id": wf.ID}).Want(200)
	handoff := func(user string) {
		t.Helper()
		setWorkflowHandoff(t, wf.ID, "qa", map[string]any{"handler": map[string]string{"type": "member", "id": user}}).Want(200)
	}
	handoff(f.memberUser)
	var request verdictItem
	record("admin").Want(201).JSON(&request)
	if request.QA == nil || !request.QA.Decider || !request.QA.RequestRecheck || request.ActorID.String() != f.adminUser {
		t.Fatal(request)
	}
	check(409)
	f.checkRelease(issue, map[string]any{"target_status": "qa"}).Want(200)
	post("admin", "qa", passed).Want(403)
	handoff(f.adminUser)
	check(409)
	post("admin", "qa", passed).Want(201)
	check(409)
	body["request_recheck"], body["recheck_of"] = false, request.ID.String()
	wantBaselineWikiCode(t, record("admin"), 422, "invalid_qa_recheck")
	body["verdict"], body["stage_kind"] = "approved", "primary_review"
	wantBaselineWikiCode(t, record("admin"), 422, "invalid_qa_recheck")
	body["stage_kind"] = "qa"
	body["reviewed_paths"] = paths[:1]
	wantBaselineWikiCode(t, record("admin"), 422, "invalid_qa_recheck_scope")
	body["reviewed_paths"] = paths
	handoff(f.memberUser)
	check(409)
	record("member").Want(201) // The reviewer cannot supply independent QA.
	check(409)
	handoff(f.adminUser)
	check(409)
	var answer verdictItem
	record("admin").Want(201).JSON(&answer)
	if answer.QA == nil || answer.QA.RecheckOf != request.ID.String() || answer.QA.Handler.ID != f.adminUser || answer.QA.Decider {
		t.Fatal(answer)
	}
	check(200)
	// A new binding changes the contract. Fresh general approvals alone
	// cannot discharge the request made under the previous binding.
	bindings, _ := issueBaselineTestRead(t, env, "member", issue)
	replacement := issueBaselineTestBody(env, "follows", "", env.target)
	replacement["id"] = bindings.Items[0].ID
	issueBaselineTestRequest(env, "member", "PUT", issue, replacement).Want(200)
	body = qaRecheckRequest(f, issue, pr, paths...)
	body["request_recheck"], body["verdict"], body["stage_kind"] = false, "approved", "primary_review"
	record("member").Want(201)
	body["stage_kind"], body["test_passed_refs"] = "qa", []string{passed}
	record("admin").Want(201)
	check(409)
	var list verdictList
	testutil.Call(t, testHandler.reviewVerdicts, f.request("member", "GET", "/verdicts", nil, map[string]string{"id": issue})).Want(200).JSON(&list)
	if list.Patches[0].Validity["qa"] != "valid" {
		t.Fatal("stale recheck replaced the current general QA status")
	}
	body["recheck_of"] = request.ID
	record("admin").Want(201)
	check(200)
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha='new' WHERE id=$1", pr)
	if got := f.checkRelease(issue, map[string]any{"target_status": "done"}).Want(409).Text(); !strings.Contains(got, "qa_recheck_required") {
		t.Fatal(got)
	}
}
