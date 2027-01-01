package main

import (
	"bytes"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
)

func executeBoundaryCheck(action string, flags ...string) (string, error) {
	cmd := newBoundaryCheckCmd()
	cmd.SetArgs(append([]string{action, baselineTestIssueID}, flags...))
	var out bytes.Buffer
	cmd.SetOut(&out)
	cmd.SetErr(io.Discard)
	err := cmd.Execute()
	return out.String(), err
}

func TestReviewedPathsBinaryDiff(t *testing.T) {
	t.Chdir(initTempGitRepo(t, "https://example.test/shop.git"))
	const name = "preview.png"
	if err := os.WriteFile(name, []byte{0, 1}, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := boundaryGit(t.Context(), ".", "add", "-N", name); err != nil {
		t.Fatal(err)
	}
	diff, err := boundaryGit(t.Context(), ".", "diff", "--", name)
	if err != nil {
		t.Fatal(err)
	}
	paths, err := reviewedPaths(t.Context(), diff)
	if err != nil || len(paths) != 1 || paths[0] != name {
		t.Fatal(paths, err)
	}
	if _, err := reviewedPaths(t.Context(), "invalid"); err == nil || !strings.Contains(err.Error(), "--reviewed-path") {
		t.Fatal(err)
	}
}

func TestBoundaryWorktreePinsPRAndScopesImports(t *testing.T) {
	t.Chdir(initTempGitRepo(t, "https://example.test/orders.git"))
	git := func(args ...string) string {
		t.Helper()
		out, err := boundaryGit(t.Context(), ".", args...)
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(out)
	}
	write := func(name, src string) {
		t.Helper()
		if err := os.WriteFile(name, []byte(src), 0600); err != nil {
			t.Fatal(err)
		}
	}
	commit := func() string {
		git("add", ".")
		git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "Snapshot")
		return git("rev-parse", "HEAD")
	}
	write("go.mod", "module shop\n")
	if err := os.Mkdir("shared", 0700); err != nil {
		t.Fatal(err)
	}
	write("go.work", "use .\nuse ./shared\n")
	write("shared/go.mod", "module shared\n")
	write("api_test.go", "package api\nfunc TestBoundary(t *testing.T) {}\n")
	const original = "package api\nimport \"shop/old\"\n"
	write("api.go", original)
	write("upstream.go", original)
	write("private.txt", "unrelated text")
	base := commit()
	write("upstream.go", "package api\nimport \"shop/upstream\"\n")
	tip := commit()
	git("checkout", "--detach", "-q", base)
	write("api.go", original+"import \"shop/new\"\n")
	head := commit()
	write("api.go", original+"import \"shop/other\"\n")
	if err := os.Remove("private.txt"); err != nil {
		t.Fatal(err)
	}
	const endpoint = "/api/issues/" + baselineTestIssueID + "/boundary-checks"
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch r.URL.Path {
		case issuePullRequestsPath(baselineTestIssueID):
			io.WriteString(w, `{"pull_requests":[{"number":42,"id":"pr-id"}]}`)
		case endpoint + "/inputs":
			io.WriteString(w, `{"added_lines":{"api.go":[3]},"test_files":["api_test.go","other/private_test.go"]}`)
		case endpoint:
			io.WriteString(w, `{"status":"violated","head_sha":"old","base_sha":"base","c4_page_slug":"design","c4_revision_number":2,"stale_patch":true,"stale_model":true,"findings":[
				{"kind":"forbidden","file":"api.go","line":3},
				{"kind":"uncovered","file":"api.go","missing_basis":"go.mod","recovery_action":"Include the module manifest."}
			],"additional_reports":[{"pr_number":45,"status":"missing","missing_basis":"patch","recovery_action":"run --worktree ."},
				{"pr_number":46,"id":"scope-id","status":"not_applicable","boundary_scope":{"repository":"github.com/org/tools","reason":"repository_out_of_scope"}}],
			"binding_candidates":[{"page_slug":"rules","section_anchor":"BR-7","revision_number":2,
			"hits":[{"pr_number":42,"path":"api/order.go","component_fqn":"shop.api","c4_page_slug":"design","c4_revision_number":3}]}]}`)
		default:
			http.NotFound(w, r)
		}
	})
	for _, pr := range []bool{true, false} {
		comparison := base
		flags := []string{"--worktree", "."}
		if pr {
			comparison = tip
			flags = append(flags, "--pr", "42")
		}
		_, err := executeBoundaryCheck("run", append(flags, "--base-sha", comparison)...)
		if err != nil {
			t.Fatal(err)
		}
		got := calls()
		post := got[len(got)-1]
		if post.Method != "POST" || post.Body["head_sha"] != head || post.Body["base_sha"] != comparison ||
			(post.Body["pull_request_id"] == "pr-id") != pr {
			t.Fatalf("wrong snapshot: %+v", post)
		}
		diff := got[len(got)-2].Body["patch_text"].(string)
		want := "shop/other"
		if pr {
			want = "shop/new"
		}
		if !strings.Contains(diff, want) || strings.Contains(diff, "shop/upstream") || strings.Contains(diff, "unrelated text") {
			t.Fatal("wrong comparison", diff)
		}
		files := post.Body["changed_files"].([]any)
		if !pr {
			deleted := files[1].(map[string]any)
			if deleted["path"] != "private.txt" || deleted["deleted"] != true {
				t.Fatal(deleted)
			}
			files = append(files[:1], files[2:]...)
		}
		changed := files[0].(map[string]any)
		if len(files) != 5 || changed["path"] != "api.go" || changed["content"] != original+"import \""+want+"\"\n" ||
			changed["added_lines"].([]any)[0] != 3.0 {
			t.Fatal(files)
		}
		mod, work := files[1].(map[string]any), files[2].(map[string]any)
		if work["context_only"] != true || work["path"] != "go.work" {
			t.Fatal(work)
		}
		sibling, test := files[3].(map[string]any), files[4].(map[string]any)
		if sibling["context_only"] != true || sibling["path"] != "shared/go.mod" || sibling["content"] != "module shared\n" {
			t.Fatal(sibling)
		}
		if mod["context_only"] != true || mod["content"] != "module shop\n" || test["context_only"] != true ||
			test["path"] != "api_test.go" || !strings.Contains(test["content"].(string), "TestBoundary") {
			t.Fatal(mod, test)
		}
	}
	out, err := executeBoundaryCheck("get", "--worktree", ".", "--pr", "42", "--c4-revision", "2")
	got := calls()
	get := got[len(got)-1]
	if err != nil || get.Method != "GET" || get.Query.Get("head_sha") != head || get.Query.Get("pull_request_id") != "pr-id" ||
		get.Query.Get("c4_revision_id") != "2" || !strings.Contains(out, "stale_patch") || !strings.Contains(out, "stale_model") || !strings.Contains(out, "api.go:3") {
		t.Fatal(get, out, err)
	}
	if !strings.Contains(out, "Missing go.mod. Include the module manifest.") ||
		!strings.Contains(out, "PR #46  not_applicable") || !strings.Contains(out, "check scope-id") ||
		!strings.Contains(out, "github.com/org/tools  repository_out_of_scope") || !strings.Contains(out, "PR #45  missing") || !strings.Contains(out, "run --worktree .") ||
		strings.Count(out, "rules#BR-7@v2") != 1 || !strings.Contains(out, "api/order.go → shop.api  design@v3") {
		t.Fatal(out)
	}
}

func TestBoundaryCheckPatchAndNativeInputs(t *testing.T) {
	const patch = "--- a/api.ts\n+++ b/api.ts\n@@ -0,0 +1 @@\n+import './db'\n"
	const native = `[{"path":"api.ts","imports":[{"line":1,"specifier":"./db"}]}]`
	file := writeBaselineInput(t, patch)
	if err := os.WriteFile("imports.json", []byte(native), 0600); err != nil {
		t.Fatal(err)
	}
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		io.WriteString(w, `{"status":"passed"}`)
	})
	out, err := executeBoundaryCheck("run", "--head-sha", "abc", "--patch-file", file, "--changed-files", "imports.json", "--output", "json")
	got := calls()
	if err != nil || len(got) != 1 || got[0].Method != "POST" || got[0].Body["patch_text"] != patch || baselineJSON(t, out)["status"] != "passed" {
		t.Fatal(got, out, err)
	}
	files, ok := got[0].Body["changed_files"].([]any)
	if !ok || len(files) != 1 || files[0].(map[string]any)["path"] != "api.ts" {
		t.Fatal(files)
	}
}

func TestBoundaryCheckRejectsOutsideWorktreeBeforeGit(t *testing.T) {
	t.Chdir(t.TempDir())
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) { http.NotFound(w, r) })
	for _, action := range []string{"run", "get"} {
		_, err := executeBoundaryCheck(action, "--worktree", "../missing")
		if err == nil || !strings.Contains(err.Error(), "--worktree must be inside the current directory") {
			t.Errorf("%s: %v", action, err)
		}
	}
	if len(calls()) != 0 {
		t.Fatal(calls())
	}
}

func TestBoundaryDisabledBeforeGit(t *testing.T) {
	t.Chdir(t.TempDir())
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		http.Error(w, "engineering_disabled", http.StatusConflict)
	})
	_, err := executeBoundaryCheck("run", "--worktree", ".")
	if err == nil || !strings.Contains(err.Error(), "engineering_disabled") || len(calls()) != 1 {
		t.Fatal("expected refusal before Git in a non-repository", err)
	}
}
