package handler

import (
	"slices"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestReviewClauseScope(t *testing.T) {
	env := newClauseDraft(t)
	f := env.f
	issue := dbfx.Issue(t, "Implement proposal", testutil.Cols{"project_id": f.project})
	env.change(issue)
	for _, table := range []string{"issue_contract_assembly_receipt", "issue_review_verdict"} {
		dbfx.Cleanup(t, "DELETE FROM "+table+" WHERE issue_id=$1", issue)
	}
	linkMergedGitHubPRForTest(t, issue, "scope")
	pr := githubPRIDForTest(t, "scope", 1)
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha='head', base_sha='base' WHERE id=$1", pr)
	agent, runtime, daemon := createRuntimeGuardAgent(t, t.Context())
	claim := func(want bool) string {
		t.Helper()
		id := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "originator_user_id": testUserID, "accountable_user_id": testUserID})
		run := claimTaskForRuntimeGuard(t, runtime, daemon)
		dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", id)
		got, _ := readContractContext(f, issue, "member")
		if strings.Contains(run.ProjectDescription, "Proposed") != want || strings.Contains(got.Preview.Text, "Proposed") != want ||
			(len(got.Receipts) > 0 && got.Receipts[0].TaskID == id) != want {
			t.Errorf("expected delivery=%t, got %+v", want, got)
		}
		return got.Preview.SnapshotSHA256
	}
	review := func(method, digest string) *testutil.Response {
		t.Helper()
		body := map[string]any{"pull_request_id": pr, "head_sha": "head", "base_sha": "base", "stage_kind": "primary_review",
			"verdict": "approved", "reviewed_paths": []string{"a.go"}, "contract_snapshot_sha256": digest}
		return testutil.Call(t, testHandler.reviewVerdicts, f.request("member", method, "/verdicts", body, map[string]string{"id": issue}))
	}
	wantBaselineWikiCode(t, review("POST", claim(false)), 409, "contract_targets_unavailable")
	env.approve(map[string]any{"kind": "milestone", "milestone": "M1"})
	wantBaselineWikiCode(t, review("POST", claim(false)), 409, "contract_targets_unavailable")
	env.milestone(issue, 1)
	digest := claim(true)
	review("POST", digest).Want(201)
	check := func(target, want string) traceBinding {
		t.Helper()
		var list verdictList
		review("GET", "").Want(200).JSON(&list)
		var matrix struct{ Items []traceRow }
		f.matrix("issue=" + issue).Want(200).JSON(&matrix)
		bindings := matrix.Items[0].Bindings
		i := slices.IndexFunc(bindings, func(b traceBinding) bool { return b.Target.ID == target })
		if i < 0 || len(bindings[i].Verdicts) == 0 {
			t.Fatalf("missing verdict for target %s", target)
		}
		v, traced := list.Items[0], bindings[i].Verdicts[0]
		if v.ID.String() != traced.ID || v.Validity != want || traced.Validity != want {
			t.Fatalf("expected %s for %s, review %s=%s, matrix %s=%s", want, target, v.ID, v.Validity, traced.ID, traced.Validity)
		}
		return bindings[i]
	}
	check(env.target, "valid")
	env.milestone(issue, 2)
	wantBaselineWikiCode(t, review("POST", claim(false)), 409, "contract_targets_unavailable")
	change := check(env.target, "stale_contract")
	if change.Receipts[0].Snapshot != digest {
		t.Fatal(change.Receipts)
	}

	// Adding an out-of-scope change leaves the delivered digest unchanged.
	follows := issueBaselineTestBody(env, "follows", "", env.basis)
	follows["id"] = change.ID
	issueBaselineTestRequest(env, "member", "PUT", issue, follows).Want(200)
	current, _ := readContractContext(f, issue, "member")
	review("POST", current.Preview.SnapshotSHA256).Want(201)
	check(env.basis, "valid")
	env.change(issue)
	mixed, _ := readContractContext(f, issue, "member")
	if mixed.Preview.SnapshotSHA256 != current.Preview.SnapshotSHA256 ||
		len(mixed.Preview.AssembledClauses) != 1 || mixed.Preview.AssembledClauses[0].TargetClauseVersionID != env.basis {
		t.Fatal(mixed)
	}
	check(env.basis, "stale_contract")
	wantBaselineWikiCode(t, review("POST", mixed.Preview.SnapshotSHA256), 409, "contract_targets_unavailable")
	env.milestone(issue, 1)
	env.complete(env.target, issue)
}

func TestReviewVerdictsPatchAndContract(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	issue := dbfx.Issue(t, "Review", testutil.Cols{"project_id": f.project})
	for _, table := range []string{"issue_review_verdict", "issue_pr_boundary_check", "issue_contract_assembly_receipt"} {
		dbfx.Cleanup(t, "DELETE FROM "+table+" WHERE issue_id=$1", issue)
	}
	linkMergedGitHubPRForTest(t, issue, "verdict")
	pr := githubPRIDForTest(t, "verdict", 1)
	actor := "member"
	call := func(method, query string, body any) *testutil.Response {
		t.Helper()
		return testutil.Call(t, testHandler.reviewVerdicts, f.request(actor, method, "/verdicts"+query, body, map[string]string{"id": issue}))
	}
	list := func(query string) verdictList {
		t.Helper()
		var got verdictList
		call("GET", query, nil).Want(200).JSON(&got)
		return got
	}
	head, base := strings.Repeat("a", 40), strings.Repeat("b", 40)
	check := func() {
		t.Helper()
		req := map[string]any{"pull_request_id": pr, "head_sha": head, "base_sha": base, "changed_files": []any{map[string]string{"path": "api/a.go", "content": "package api"}}}
		testutil.Call(t, testHandler.prBoundaryChecks, f.request(actor, "POST", "/boundary-checks", req, map[string]string{"id": issue})).Want(200)
	}
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1,base_sha=$3 WHERE id=$2", head, pr, base)
	initial := map[string]any{"stage_kind": "admission", "verdict": "exempted", "pull_request_id": pr,
		"head_sha": head, "base_sha": base, "reviewed_paths": []string{"api/a.go"}}
	check()
	dbfx.Exec(t, "UPDATE github_pull_request SET base_sha='' WHERE id=$1", pr)
	// An old report alone cannot establish the PR's current base.
	wantBaselineWikiCode(t, call("POST", "", initial), 409, "stale_patch")
	dbfx.Exec(t, "UPDATE github_pull_request SET base_sha=$1 WHERE id=$2", base, pr)
	if got := list(""); len(got.Items) != 0 || got.Patches[0].Validity["primary_review"] != "missing" ||
		got.Patches[0].State != "merged" || got.Patches[0].Repository != "github.com/acme/verdict" {
		t.Fatal(got)
	}
	initial["summary"] = "Documentation only"
	initial["test_passed_refs"] = []string{dbfx.Comment(t, issue, "Scope note")}
	wantBaselineWikiCode(t, call("POST", "", initial), 422, "invalid_review_evidence")
	delete(initial, "test_passed_refs")
	var admission verdictItem
	call("POST", "", initial).Want(201).JSON(&admission)
	if admission.ClauseVersions == nil || admission.EvidenceRefs == nil || len(admission.EvidenceRefs) != 0 || admission.Verdict != "exempted" || admission.Summary != initial["summary"] {
		t.Fatal(admission)
	}
	if v := list("?since=" + admission.ID.String() + "&head_sha=" + head + "&base_sha=" + base).Items[0]; v.Validity != "valid" || v.ScopeIncomplete {
		t.Fatal(v)
	}
	bind := func(v string) {
		t.Helper()
		issueBaselineTestRequest(env, "member", "POST", issue, issueBaselineTestBody(env, "follows", "", v)).Want(200)
	}
	bind(env.basis)
	agent, runtime, daemon := createRuntimeGuardAgent(t, t.Context())
	f.agent = agent
	f.task = dbfx.Task(t, f.agent, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "originator_user_id": testUserID, "accountable_user_id": testUserID})
	claimTaskForRuntimeGuard(t, runtime, daemon)
	actor = "task"
	receipt, _ := readContractContext(f, issue, actor)
	digest := receipt.Receipts[0].SnapshotSHA256
	comment := dbfx.Comment(t, issue, "Reviewed")
	input := map[string]any{"stage_kind": "primary_review", "verdict": "approved", "pull_request_id": pr, "head_sha": head, "base_sha": base,
		"reviewed_paths": []string{"api/a.go", "web/b.ts"}, "summary": "Original", "evidence_refs": []string{comment}, "contract_snapshot_sha256": digest}
	var original verdictItem
	call("POST", "", input).Want(201).JSON(&original)
	bind(env.basisSemanticSame)
	got := list("")
	if len(got.Items) != 2 || got.Items[1].Validity != "stale_contract" || got.Items[0].Validity != "valid" || got.Items[0].ClauseVersions[0].TargetClauseVersionID != env.basis || got.Items[0].TaskID.String() != f.task {
		t.Fatal(got)
	}
	bind(env.target)
	got = list("")
	if v := got.Items[0]; v.Validity != "stale_contract" || len(v.AffectedClauses) != 1 || v.AffectedClauses[0].TargetClauseVersionID != env.target {
		t.Fatal(v)
	}
	input["contract_snapshot_sha256"] = got.Digest
	wantBaselineWikiCode(t, call("POST", "", input), 409, "stale_contract")
	actor = "member"
	input["stage_kind"], input["summary"] = "re_review", "Updated"
	call("POST", "", input).Want(201)
	dbfx.Exec(t, "UPDATE github_pull_request SET base_sha='' WHERE id=$1", pr)
	if list("").Items[0].Validity != "stale_patch" {
		t.Fatal("unknown PR base reused the last boundary report")
	}
	base = strings.Repeat("c", 40)
	dbfx.Exec(t, "UPDATE github_pull_request SET base_sha=$1 WHERE id=$2", base, pr)
	wantBaselineWikiCode(t, call("POST", "", input), 409, "stale_patch")
	if got = list(""); got.Items[0].Validity != "stale_patch" || !got.Items[0].ScopeIncomplete {
		t.Fatal(got)
	}
	empty := list("?since=" + got.Items[0].ID.String() + "&head_sha=" + head + "&base_sha=" + base).Items[0]
	if empty.Validity != "stale_patch" || empty.ScopeIncomplete || empty.IncrementalRecheckPaths == nil || len(empty.IncrementalRecheckPaths) != 0 {
		t.Fatal(empty)
	}
	wantBaselineWikiCode(t, call("GET", "?changed_path=api/a.go", nil), 400, "invalid_review_delta")
	input["base_sha"] = base
	input["stage_kind"] = "qa"
	call("POST", "", input).Want(201)
	head = strings.Repeat("d", 40)
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1 WHERE id=$2", head, pr)
	if got = list(""); got.Patches[0].Validity["qa"] != "stale_patch" {
		t.Fatal(got)
	}
	wantBaselineWikiCode(t, call("POST", "", input), 409, "stale_patch")
	wantBaselineWikiCode(t, call("GET", "?since="+got.Items[0].ID.String()+"&head_sha="+head+"&changed_path=api/a.go", nil), 409, "stale_patch")
	f.create("session", "Architecture", "architecture", nil, nil, "## [AR-1] Map\n```c4\nspecification { element system }\nmodel { api = system 'API' { metadata { path 'api'\n clause 'BR-1' } } }\n```\n")
	check()
	got = list("?since=" + got.Items[0].ID.String() + "&head_sha=" + head + "&base_sha=" + base + "&changed_path=api/a.go&changed_path=api/new.go")
	if v := got.Items[0]; v.ScopeIncomplete || !slices.Equal(v.IncrementalRecheckPaths, []string{"api/a.go", "api/new.go"}) || !slices.Equal(v.Components, []string{"api"}) || len(v.AffectedClauses) != 1 {
		t.Fatal(v)
	}
	input["head_sha"] = head
	input["verdict"] = "changes_requested"
	call("POST", "", input).Want(201)
	got = list("")
	if len(got.Items) != 5 || got.Items[0].Verdict != "changes_requested" || !got.Items[0].Latest || got.Items[1].Latest || got.Items[1].Validity != "stale_patch" {
		t.Fatal(got)
	}
	if v := got.Items[3]; v.ID != original.ID || v.Summary != "Original" || v.ContractSnapshotSha256 != digest || v.EvidenceRefs[0].ID != comment || v.Verdict != "approved" {
		t.Fatal(v)
	}
	input["evidence_refs"] = []string{dbfx.Comment(t, dbfx.Issue(t, "Another"), "Unrelated")}
	call("POST", "", input).Want(422)
	input["reviewed_paths"] = []string{"../other"}
	call("POST", "", input).Want(422)
	dbfx.Exec(t, "DELETE FROM issue_pull_request WHERE issue_id=$1", issue)
	if got = list(""); len(got.Items) != 5 || got.Items[0].Validity != "stale_patch" {
		t.Fatal(got)
	}
}

func TestReviewVerdictsHistoryAndRevocation(t *testing.T) {
	source, target := newIssueBaselineTestEnv(t, true), newIssueBaselineTestEnv(t, true)
	f := source.f
	issue := dbfx.Issue(t, "Cross-project review", testutil.Cols{"project_id": f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_review_verdict WHERE issue_id=$1", issue)
	dbfx.Cleanup(t, "DELETE FROM issue_pr_boundary_check WHERE issue_id=$1", issue)
	linkMergedGitHubPRForTest(t, issue, "private-review")
	pr := githubPRIDForTest(t, "private-review", 1)
	addProjectMemberRow(t, target.f.project, f.memberUser)
	issueBaselineTestRequest(source, "member", "POST", issue, issueBaselineTestBody(target, "verifies", "", target.target)).Want(200)
	current, _ := readContractContext(f, issue, "member")
	head, base := strings.Repeat("1", 40), strings.Repeat("2", 40)
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1, base_sha=$2 WHERE id=$3", head, base, pr)
	args := map[string]string{"id": issue}
	req := map[string]any{"pull_request_id": pr, "head_sha": head, "base_sha": base}
	testutil.Call(t, testHandler.prBoundaryChecks, f.request("member", "POST", "/boundary-checks", req, args)).Want(200)
	req["stage_kind"], req["verdict"], req["reviewed_paths"] = "admission", "approved", []string{"a.go"}
	req["contract_snapshot_sha256"] = current.Preview.SnapshotSHA256
	comment := dbfx.Comment(t, issue, "Review evidence")
	req["summary"], req["evidence_refs"] = "Approved export", []string{comment}
	call := func(method string) *testutil.Response {
		return testutil.Call(t, testHandler.reviewVerdicts, f.request("member", method, "/verdicts", req, args))
	}
	var recorded verdictItem
	call("POST").Want(201).JSON(&recorded)
	check := func(historical bool) {
		t.Helper()
		var response verdictList
		call("GET").Want(200).JSON(&response)
		if len(response.Items) != 1 {
			t.Fatal(response)
		}
		v := response.Items[0]
		if v.ID != recorded.ID || v.Summary != "Approved export" || v.EvidenceRefs[0].ID != comment ||
			v.ClauseVersions[0].TargetClauseVersionID != target.target || v.Historical != historical || v.Latest == historical ||
			(historical && v.Validity != "missing") || (!historical && v.Validity != "valid") {
			t.Fatal(v)
		}
	}
	restricted := func() {
		t.Helper()
		var history verdictList
		body := call("GET").Want(200).JSON(&history).Text()
		if history.Restricted != 1 || len(history.Items) != 0 || strings.Contains(body, target.clause) || strings.Contains(body, current.Preview.SnapshotSHA256) || strings.Contains(body, comment) {
			t.Fatal(body)
		}
	}
	for _, project := range []baselineWikiFixture{f, target.f} {
		testutil.Call(t, testHandler.LabrastroPatchEngineering, project.request("session", "PATCH", "/engineering", map[string]any{"enabled": false}, nil)).Want(200)
		check(true)
		call("POST").Want(409)
		project.enable()
		check(false)
	}
	update := func(fields map[string]any) {
		t.Helper()
		testutil.Call(t, testHandler.UpdateIssue, f.request("session", "PUT", "/api/issues/"+issue, fields, args)).Want(200)
	}
	update(map[string]any{"status": "done"})
	check(true)
	call("POST").Want(409)
	update(map[string]any{"project_id": nil})
	check(true)
	call("POST").Want(422)
	removeProjectMemberRow(t, f.project, f.memberUser)
	restricted()
	addProjectMemberRow(t, f.project, f.memberUser)
	destination := newIssueBaselineTestEnv(t, false)
	update(map[string]any{"project_id": destination.f.project, "status": "in_progress"})
	check(true)
	update(map[string]any{"project_id": f.project, "status": "done"})
	check(true)
	update(map[string]any{"status": "in_progress"})
	check(false)
	removeProjectMemberRow(t, target.f.project, f.memberUser)
	restricted()
	call("POST").Want(403)
	dbfx.Exec(t, "DELETE FROM issue_baseline_clause_binding WHERE issue_id=$1", issue)
	restricted()
	if err := deleteProjectEngineering(t.Context(), testHandler.Queries, parseUUID(testWorkspaceID), parseUUID(target.f.project)); err != nil {
		t.Fatal(err)
	}
	if dbfx.Count(t, "SELECT count(*) FROM issue_review_verdict WHERE issue_id=$1", issue) != 0 {
		t.Fatal("retained restricted history after deletion")
	}
}
