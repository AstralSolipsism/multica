package handler

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestPRBoundaryCheckImplicitHeadingRenamedInDraft(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	issue := dbfx.Issue(t, "Review effective model", testutil.Cols{"project_id": f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_pr_boundary_check WHERE issue_id=$1", issue)
	const model = "\n```c4\nspecification { element system }\nmodel { api = system 'API' }\n```\n"
	page := f.create("admin", "Design", "design", nil, nil, "## Original"+model)
	f.tryWrite("admin", "design", map[string]any{
		"base_revision_number": 1, "content_markdown": "## Renamed" + model,
		"draft_clause_keys": []string{page.Page.ID + "#Renamed"},
	}).Want(200)
	var result boundaryResponse
	req := f.request("member", "POST", "/boundary-checks", map[string]any{"head_sha": "worktree"}, map[string]string{"id": issue})
	testutil.Call(t, testHandler.prBoundaryChecks, req).Want(200).JSON(&result)
	if result.C4RevisionNumber != 1 {
		t.Fatal(result)
	}
}

func TestPRBoundaryCheckRevisionAndLinkedHead(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	issue := dbfx.Issue(t, "Review dependencies", testutil.Cols{"project_id": f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_pr_boundary_check WHERE issue_id=$1", issue)
	dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE issue_id=$1", issue)
	call := func(method, query string, body any) *testutil.Response {
		return testutil.Call(t, testHandler.prBoundaryChecks, f.request("member", method, "/boundary-checks"+query, body, map[string]string{"id": issue}))
	}
	post := map[string]any{"head_sha": "worktree"}
	var result boundaryResponse
	call("POST", "", post).Want(200).JSON(&result)
	if result.Status != "no_model" {
		t.Fatal(result)
	}
	const page = "## [AR-0] Types\n```c4\nspecification { element system }\n```\n" +
		"## [AR-1] Architecture\n```c4\n" + `model {
  api = system 'API' { metadata { path 'api' } }
  data = system 'Data' { metadata { path 'db' } }
}` + "\n```\n"
	f.create("admin", "Design", "design", nil, nil, page)
	next := strings.Replace(page, "\n}", "\n  api -> data 'reads'\n}", 1)
	f.tryWrite("admin", "design", map[string]any{"base_revision_number": 1, "content_markdown": next, "draft_clause_keys": []string{"AR-1"}}).Want(200)
	linkMergedGitHubPRForTest(t, issue, "boundary-check")
	var pr string
	dbfx.QueryRow(t, "SELECT pull_request_id FROM issue_pull_request WHERE issue_id=$1", issue).Scan(&pr)
	head := strings.Repeat("a", 40)
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1,base_sha=$3 WHERE id=$2", head, pr, strings.Repeat("b", 40))
	post["pull_request_id"] = pr
	post["base_sha"] = strings.Repeat("b", 40)
	post["changed_files"] = []any{map[string]any{"path": "api/main.go", "content": "package api\nimport \"shop/db\"\n"},
		map[string]any{"path": "go.mod", "context_only": true, "content": "module shop\n"}}
	call("POST", "", post).Want(409)
	post["head_sha"] = head
	call("POST", "", post).Want(200).JSON(&result)
	if result.Status != "violated" || result.C4RevisionNumber != 1 || result.ForbiddenCount != 1 || !strings.Contains(string(result.Findings), `"line":2`) {
		t.Fatalf("%+v %s", result, result.Findings)
	}
	first := result.ID
	var clause, target string
	dbfx.QueryRow(t, "SELECT clause_id,id FROM project_baseline_clause_version WHERE project_id=$1 AND version_state='draft'", f.project).Scan(&clause, &target)
	approval := map[string]any{"clause_version_id": target, "activation_rule": "manual_decider", "applies_to_scope": map[string]any{"kind": "bound_issues", "issue_ids": []string{issue}}}
	testutil.Call(t, testHandler.baselineClauses, f.request("admin", "POST", "/baseline/clauses/"+clause+"/pending-versions", approval, map[string]string{"clauseId": clause})).Want(200)
	env := issueBaselineTestEnv{f: f, clause: clause}
	issueBaselineTestRequest(env, "member", "POST", issue, issueBaselineTestBody(env, "verifies", "", target)).Want(200)
	call("GET", "?head_sha="+head, nil).Want(200).JSON(&result)
	if !result.StaleModel || result.ID != first {
		t.Fatal(result)
	}
	call("POST", "", post).Want(200).JSON(&result)
	if result.Status != "passed" || result.C4RevisionNumber != 2 || result.AllowedCount != 1 || result.ID == first {
		t.Fatal(result)
	}
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha='other' WHERE id=$1", pr)
	call("GET", "?pull_request_id="+pr+"&c4_revision_id=1", nil).Want(200).JSON(&result)
	if !result.StalePatch || result.ID != first {
		t.Fatal(result)
	}
	var none json.RawMessage
	call("GET", "?head_sha=other", nil).Want(200).JSON(&none)
	if string(none) != "null" {
		t.Fatal(string(none))
	}
	dbfx.Exec(t, "UPDATE project_engineering SET enabled=false WHERE project_id=$1", f.project)
	wantBaselineWikiCode(t, call("GET", "", nil), 409, "engineering_disabled")
	wantBaselineWikiCode(t, call("POST", "", post), 409, "engineering_disabled")
	if err := deleteProjectEngineering(t.Context(), testHandler.Queries, parseUUID(testWorkspaceID), parseUUID(f.project)); err != nil {
		t.Fatal(err)
	}
	call("GET", "", nil).Want(200).JSON(&none)
	if string(none) != "null" {
		t.Fatal("project deletion retained the report")
	}
}

func TestBoundaryWorktreeInputs(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	issue := dbfx.Issue(t, "Review patch", testutil.Cols{"project_id": f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_pr_boundary_check WHERE issue_id=$1", issue)
	const model = "## [AR-1] Design\n```c4\nspecification { element system\ntag contract }\n" + `model {
  api = system 'API' {
    #contract
    metadata {
      path 'api'
      test 'api/api_test.go::TestBoundary'
    }
  }
  data = system 'Data' { metadata { path 'db' } }
}` + "\n```\n"
	f.create("admin", "Design", "design", nil, nil, model)
	params := map[string]string{"id": issue}
	inputs := func(patch string) *testutil.Response {
		return testutil.Call(t, testHandler.boundaryInputs, f.request("member", "POST", "/boundary-checks/inputs", map[string]any{"c4_revision_id": "1", "patch_text": patch}, params))
	}
	inputs("bad patch").Want(422)
	var result struct {
		Added map[string][]int `json:"added_lines"`
		Tests []string         `json:"test_files"`
	}
	inputs("--- a/api/api.go\n+++ b/api/api.go\n@@ -2,0 +3 @@\n+import \"shop/db\"\n").Want(200).JSON(&result)
	lines := result.Added["api/api.go"]
	if len(lines) != 1 || lines[0] != 3 || len(result.Tests) != 1 || result.Tests[0] != "api/api_test.go" {
		t.Fatal(result)
	}
	body := map[string]any{"head_sha": "patch", "changed_files": []any{
		map[string]any{"path": "api/api.go", "added_lines": lines, "content": "package api\nimport \"shop/old\"\nimport \"shop/db\"\n"},
		map[string]any{"path": "go.mod", "context_only": true, "content": "module shop\n"},
		map[string]any{"path": result.Tests[0], "context_only": true, "content": "package api\nfunc TestBoundary(t *testing.T) {}\n"},
	}}
	var report boundaryResponse
	testutil.Call(t, testHandler.prBoundaryChecks, f.request("member", "POST", "/boundary-checks", body, params)).Want(200).JSON(&report)
	if report.ForbiddenCount != 1 || report.UnknownCount != 0 || report.UncoveredCount != 0 || !strings.Contains(string(report.Findings), `"line":3`) {
		t.Fatal(string(report.Findings))
	}
}
