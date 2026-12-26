package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/boundaries"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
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
	write("api_test.go", "package api\nfunc TestBoundary(t *testing.T) {}\n")
	const original = "package api\nimport \"shop/old\"\n"
	write("api.go", original)
	write("upstream.go", original)
	base := commit()
	write("upstream.go", "package api\nimport \"shop/upstream\"\n")
	tip := commit()
	git("checkout", "--detach", "-q", base)
	write("api.go", original+"import \"shop/new\"\n")
	head := commit()
	write("api.go", original+"import \"shop/other\"\n")
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{ID: "api", Tags: []string{"contract"}, Metadata: map[string]any{"path": "api.go", "test": "api_test.go::TestBoundary"}},
		{ID: "new", Metadata: map[string]any{"path": "new"}},
	}}
	const endpoint = "/api/issues/" + baselineTestIssueID + "/boundary-checks"
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch r.URL.Path {
		case issuePullRequestsPath(baselineTestIssueID):
			io.WriteString(w, `{"pull_requests":[{"number":42,"id":"pr-id"}]}`)
		case endpoint:
			io.WriteString(w, `{"status":"violated","head_sha":"old","base_sha":"base","c4_page_slug":"design","c4_revision_number":2,"stale_patch":true,"stale_model":true,"findings":[{"kind":"forbidden","file":"api.go","line":3}]}`)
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
		raw, err := json.Marshal(post.Body["changed_files"])
		if err != nil {
			t.Fatal(err)
		}
		var files []boundaries.File
		if err := json.Unmarshal(raw, &files); err != nil {
			t.Fatal(err)
		}
		report, err := boundaries.Check(model, "", files)
		if err != nil || len(report.Findings) != 1 || report.Findings[0].Line != 3 ||
			pr && report.Forbidden != 1 || !pr && report.Unknown != 1 {
			t.Fatal(pr, report, err)
		}
	}
	out, err := executeBoundaryCheck("get", "--worktree", ".", "--pr", "42", "--c4-revision", "2")
	got := calls()
	get := got[len(got)-1]
	if err != nil || get.Method != "GET" || get.Query.Get("head_sha") != head || get.Query.Get("pull_request_id") != "pr-id" ||
		get.Query.Get("c4_revision_id") != "2" || !strings.Contains(out, "stale_patch") || !strings.Contains(out, "stale_model") || !strings.Contains(out, "api.go:3") {
		t.Fatal(get, out, err)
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
