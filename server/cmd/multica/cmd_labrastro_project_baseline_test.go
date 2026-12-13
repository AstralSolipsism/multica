package main

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

const baselineTestProject = "10000000-0000-4000-8000-000000000001"
const baselineTestPageID = "20000000-0000-4000-8000-000000000001"
const baselineTestRevisionID = "30000000-0000-4000-8000-000000000001"
const baselineTestIssueID = "40000000-0000-4000-8000-000000000001"

type baselineTestCall struct {
	Method, Path string
	Query        url.Values
	Body         map[string]any
	// Fields carries multipart form values (and the uploaded filename under
	// "file") from an attachment upload.
	Fields map[string]string
}

func serveBaseline(t *testing.T, respond func(http.ResponseWriter, *http.Request, map[string]any)) (*httptest.Server, func() []baselineTestCall) {
	t.Helper()
	var mu sync.Mutex
	calls := []baselineTestCall{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer mat_baseline_test" || r.Header.Get("X-Workspace-ID") != "offline-workspace" {
			t.Error("request lost task credentials or workspace")
		}
		var body map[string]any
		fields := map[string]string{}
		contentType := r.Header.Get("Content-Type")
		switch {
		case r.Method == "POST" && strings.HasPrefix(contentType, "multipart/form-data"):
			if err := r.ParseMultipartForm(4 << 20); err != nil {
				t.Error(err)
				break
			}
			for name, values := range r.MultipartForm.Value {
				fields[name] = values[0]
			}
			if _, header, err := r.FormFile("file"); err == nil {
				fields["file"] = header.Filename
			}
		case r.Method == "POST" || r.Method == "PATCH" || r.Method == "PUT":
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
		}
		mu.Lock()
		calls = append(calls, baselineTestCall{r.Method, r.URL.Path, r.URL.Query(), body, fields})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		respond(w, r, body)
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MULTICA_SERVER_URL", srv.URL)
	t.Setenv("MULTICA_TOKEN", "mat_baseline_test")
	t.Setenv("MULTICA_WORKSPACE_ID", "offline-workspace")
	return srv, func() []baselineTestCall { mu.Lock(); defer mu.Unlock(); return append([]baselineTestCall{}, calls...) }
}

func executeBaseline(t *testing.T, args ...string) (string, string, int) {
	t.Helper()
	root := &cobra.Command{Use: "multica", SilenceErrors: true, SilenceUsage: true}
	root.PersistentFlags().String("profile", "", "")
	root.PersistentFlags().String("server-url", "", "")
	root.PersistentFlags().String("workspace-id", "", "")
	project := &cobra.Command{Use: "project"}
	project.AddCommand(newLabrastroProjectBaselineCmd())
	root.AddCommand(project)
	var out, stderr bytes.Buffer
	root.SetOut(&out)
	root.SetErr(&stderr)
	root.SetArgs(append([]string{"project", "baseline"}, args...))
	cmd, err := root.ExecuteC()
	if err != nil {
		fmt.Fprintln(&stderr, cli.FormatError(err, false))
	}
	return out.String(), stderr.String(), labrastroBaselineExitCode(cmd, err)
}

func baselineJSON(t *testing.T, s string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(s), &m); err != nil {
		t.Fatalf("stdout is not one JSON object: %v\n%s", err, s)
	}
	return m
}

func writeBaselineInput(t *testing.T, content string) string {
	t.Helper()
	t.Chdir(t.TempDir())
	if err := os.WriteFile("content.md", []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	return "content.md"
}

// ---------- stub payloads ----------

func baselineWikiPage(slug, title string, number int32) map[string]any {
	return map[string]any{
		"id": baselineTestPageID, "slug": slug, "title": title, "parent_id": nil,
		"position": 0, "archived_at": nil, "current_revision_number": number,
		"created_at": "2026-11-01T00:00:00Z", "updated_at": "2026-11-01T00:00:00Z",
	}
}

func baselineWikiRevision(slug, title string, number int32, kind, content string) map[string]any {
	return map[string]any{
		"id": baselineTestRevisionID, "page_id": baselineTestPageID, "revision_number": number,
		"revision_kind": kind, "title": title, "slug": slug, "parent_id": nil, "position": 0,
		"content_markdown": content, "change_summary": "中文摘要", "base_revision_id": nil,
		"restored_from_revision_id": nil, "source_issue_id": nil,
		"created_by_type": "member", "created_by_id": "90000000-0000-4000-8000-000000000001",
		"created_by_task_id": nil, "created_at": "2026-11-01T00:00:00Z",
	}
}

func baselineWikiWriteResult(slug, title string, number int32, kind, content string, rebased bool) map[string]any {
	return map[string]any{
		"page":     baselineWikiPage(slug, title, number),
		"revision": baselineWikiRevision(slug, title, number, kind, content),
		"rebased":  rebased,
	}
}

func baselineWikiTree(pages ...map[string]any) map[string]any {
	return map[string]any{"pages": pages, "limits": map[string]int{"max_depth": 6, "max_pages": 500}}
}

func baselineWikiTreePage(slug, title string, number int32, sections []map[string]any, archived bool) map[string]any {
	page := baselineWikiPage(slug, title, number)
	page["depth"] = 1
	page["revision_count"] = number
	page["current"] = map[string]any{
		"number": number, "kind": "create", "created_at": "2026-11-01T00:00:00Z",
		"created_by_type": "member", "created_by_id": "90000000-0000-4000-8000-000000000001",
		"change_summary": "新建页面",
	}
	if sections == nil {
		sections = []map[string]any{}
	}
	page["sections"] = sections
	if archived {
		page["archived_at"] = "2026-11-02T00:00:00Z"
	}
	return page
}

func baselineWriteJSON(w http.ResponseWriter, status int, payload map[string]any) {
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(payload)
}

// ---------- flag validation (exit 2, no server traffic) ----------

func TestLabrastroBaselineFlagValidation(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
		hint string
	}{
		{"write without page", []string{"write", baselineTestProject, "--base", "1", "--content-file", "x.md"}, "--page is required"},
		{"write without base", []string{"write", baselineTestProject, "--page", "p", "--content-file", "x.md"}, "--base is required"},
		{"write bad base", []string{"write", baselineTestProject, "--page", "p", "--base", "0", "--content-file", "x.md"}, "positive 32-bit integer"},
		{"write without content", []string{"write", baselineTestProject, "--page", "p", "--base", "1"}, "--content-file is required"},
		{"write both sections", []string{"write", baselineTestProject, "--page", "p", "--base", "1", "--section", "a", "--delete-section", "b", "--content-file", "x.md"}, "not both"},
		{"create without title", []string{"create", baselineTestProject}, "--title is required"},
		{"rename without change", []string{"rename", baselineTestProject, "--page", "p", "--base", "1"}, "--title and/or --slug"},
		{"move without target", []string{"move", baselineTestProject, "--page", "p", "--base", "1"}, "--parent"},
		{"archive without base", []string{"archive", baselineTestProject, "--page", "p"}, "--base is required"},
		{"rollback without to", []string{"rollback", baselineTestProject, "--page", "p", "--base", "1"}, "--to is required"},
		{"diff without from", []string{"diff", baselineTestProject, "--page", "p"}, "--from is required"},
		{"history without page", []string{"history", baselineTestProject}, "--page is required"},
		{"get revision without page", []string{"get", baselineTestProject, "--revision", "2"}, "--revision requires --page"},
		{"search without query", []string{"search", baselineTestProject}, "exactly one project ID and one query string"},
		{"two project args", []string{"tree", baselineTestProject, "extra"}, "exactly one project ID"},
		{"bad output", []string{"tree", baselineTestProject, "--output", "yaml"}, "unsupported --output"},
		{"get retired index flag", []string{"get", baselineTestProject, "--index"}, "--index is retired: use `multica project baseline map <project-id>`"},
		{"get retired candidate flag", []string{"get", baselineTestProject, "--candidate"}, "--candidate is retired"},
		{"get retired chapter module key", []string{"get", baselineTestProject, "--chapter", "module:overview"}, "use `get --page overview`"},
		{"get retired chapter slug", []string{"get", baselineTestProject, "--chapter", "overview"}, "use `get --page overview`"},
		{"get retired chapter revision", []string{"get", baselineTestProject, "--page", "p", "--revision", "3:2"}, "chapter:number is retired"},
		{"diff retired chapter", []string{"diff", baselineTestProject, "--page", "p", "--chapter", "module:arch"}, "use `diff --page arch`"},
		{"bad limit", []string{"history", baselineTestProject, "--page", "p", "--limit", "0"}, "positive 32-bit integer"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
				t.Errorf("validation failure reached the server: %s %s", r.Method, r.URL.Path)
				w.WriteHeader(500)
			})
			out, stderr, code := executeBaseline(t, tc.args...)
			if code != 2 || out != "" || !strings.Contains(stderr, tc.hint) {
				t.Fatalf("exit=%d out=%q stderr=%q want hint %q", code, out, stderr, tc.hint)
			}
			if len(calls()) != 0 {
				t.Fatal("validation failure issued requests")
			}
		})
	}
}

// ---------- tree / get ----------

func TestLabrastroBaselineTree(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		if !strings.HasSuffix(r.URL.Path, "/baseline/tree") {
			t.Errorf("unexpected request %s", r.URL.Path)
			w.WriteHeader(404)
			return
		}
		outline := []map[string]any{{"anchor": "goal", "title": "目标", "level": 2}}
		if r.URL.Query().Get("sections") == "false" {
			outline = nil
		}
		baselineWriteJSON(w, 200, baselineWikiTree(
			baselineWikiTreePage("overview", "总览", 2, outline, false),
			baselineWikiTreePage("legacy", "旧页", 1, nil, true),
		))
	})
	out, stderr, code := executeBaseline(t, "tree", baselineTestProject)
	if code != 0 || stderr != "" {
		t.Fatalf("tree failed: %d %s %s", code, out, stderr)
	}
	for _, want := range []string{"overview v2 总览", "# 目标", "(1 archived page(s)"} {
		if !strings.Contains(out, want) {
			t.Fatalf("tree output missing %q: %s", want, out)
		}
	}
	if strings.Contains(out, "legacy v1") {
		t.Fatalf("archived page listed as live: %s", out)
	}

	out, _, code = executeBaseline(t, "tree", baselineTestProject, "--no-sections")
	if code != 0 || strings.Contains(out, "# 目标") {
		t.Fatalf("--no-sections ignored: %s", out)
	}
	last := calls()[len(calls())-1]
	if last.Query.Get("sections") != "false" {
		t.Fatalf("sections query=%q", last.Query.Get("sections"))
	}

	out, _, code = executeBaseline(t, "tree", baselineTestProject, "--output", "json")
	if code != 0 || len(baselineJSON(t, out)["pages"].([]any)) != 2 {
		t.Fatalf("tree json: %d %s", code, out)
	}
}

// The tree prints pre-order (a child never before its parent) with one indent
// per depth level and outlines only H2/H3 headings.
func TestLabrastroBaselineTreePreOrder(t *testing.T) {
	_, _ = serveBaseline(t, func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
		const parentID = "20000000-0000-4000-8000-000000000002"
		child := baselineWikiTreePage("arch", "架构", 1, nil, false)
		child["id"], child["parent_id"], child["depth"] = "30000000-0000-4000-8000-000000000003", parentID, 2
		parent := baselineWikiTreePage("overview", "总览", 2, []map[string]any{
			{"anchor": "top", "title": "一级不列", "level": 1},
			{"anchor": "goal", "title": "目标", "level": 2},
			{"anchor": "deep", "title": "四级不列", "level": 4},
		}, false)
		parent["id"] = parentID
		// The child deliberately arrives before its parent.
		baselineWriteJSON(w, 200, baselineWikiTree(child, parent))
	})
	out, stderr, code := executeBaseline(t, "tree", baselineTestProject)
	atParent, atChild := strings.Index(out, "overview v2 总览\n"), strings.Index(out, "  arch v1 架构\n")
	if code != 0 || stderr != "" || atParent < 0 || atChild < atParent || !strings.Contains(out, "# 目标") {
		t.Fatalf("tree not pre-order with depth indents: %d %q %q", code, out, stderr)
	}
	for _, unwanted := range []string{"一级不列", "四级不列"} {
		if strings.Contains(out, unwanted) {
			t.Fatalf("tree outlined %q:\n%s", unwanted, out)
		}
	}
}

// A pure reorder sends no parent key, --root sends parent:null and --first
// sends after:"first"; rename carries the base like every write.
func TestLabrastroBaselineMoveBodies(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
		baselineWriteJSON(w, 200, baselineWikiWriteResult("mv", "移动页", 2, "move", "正文", false))
	})
	for _, tc := range []struct {
		args  []string
		check func(body map[string]any) bool
	}{
		{[]string{"--root"}, func(b map[string]any) bool {
			parent, ok := b["parent"]
			return ok && parent == nil && b["base_revision_number"] == float64(3)
		}},
		{[]string{"--after", "sibling"}, func(b map[string]any) bool { _, ok := b["parent"]; return !ok && b["after"] == "sibling" }},
		{[]string{"--first"}, func(b map[string]any) bool { _, ok := b["parent"]; return !ok && b["after"] == "first" }},
	} {
		out, stderr, code := executeBaseline(t, append([]string{"move", baselineTestProject, "--page", "mv", "--base", "3"}, tc.args...)...)
		if code != 0 || !strings.Contains(out, "moved: mv v2") {
			t.Fatalf("move %v: %d %q %q", tc.args, code, out, stderr)
		}
		if body := calls()[len(calls())-1].Body; !tc.check(body) {
			t.Fatalf("move %v body: %+v", tc.args, body)
		}
	}
	_, _, code := executeBaseline(t, "rename", baselineTestProject, "--page", "mv", "--base", "7", "--title", "改名")
	if body := calls()[len(calls())-1].Body; code != 0 || body["base_revision_number"] != float64(7) || body["title"] != "改名" {
		t.Fatalf("rename: %d %+v", code, body)
	}
}

func TestLabrastroBaselineTreeEmpty(t *testing.T) {
	_, _ = serveBaseline(t, func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
		baselineWriteJSON(w, 200, baselineWikiTree())
	})
	out, _, code := executeBaseline(t, "tree", baselineTestProject)
	if code != 0 || !strings.Contains(out, "(no pages") {
		t.Fatalf("empty tree: %d %q", code, out)
	}
	out, stderr, code := executeBaseline(t, "get", baselineTestProject, "--section", "missing")
	if code != 2 || out != "" || !strings.Contains(stderr, "multica project baseline map <project-id>") {
		t.Fatalf("missing section: %d %q %q", code, out, stderr)
	}
}

func TestLabrastroBaselineGet(t *testing.T) {
	const body = "## 目标\n交付正文"
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch {
		case r.URL.Path == "/api/issues/"+baselineTestIssueID:
			baselineWriteJSON(w, 200, map[string]any{"id": baselineTestIssueID, "identifier": "OL-7", "title": "源 issue"})
		case strings.HasSuffix(r.URL.Path, "/baseline/pages/overview"):
			if r.URL.Query().Get("revision") != "" && r.URL.Query().Get("revision") != "1" {
				t.Error("wrong revision query")
			}
			baselineWriteJSON(w, 200, map[string]any{
				"page": baselineWikiPage("overview", "总览", 1), "revision": baselineWikiRevision("overview", "总览", 1, "create", body),
				"content_markdown": body,
			})
		case strings.HasSuffix(r.URL.Path, "/baseline/pages/overview") == false && strings.Contains(r.URL.Path, "/section"):
			baselineWriteJSON(w, 200, map[string]any{})
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			w.WriteHeader(404)
		}
	})
	out, stderr, code := executeBaseline(t, "get", baselineTestProject, "--page", "overview", "--output", "markdown")
	if code != 0 || !strings.Contains(out, body) {
		t.Fatalf("get markdown: %d %q %q", code, out, stderr)
	}
	// Markdown stdout stays byte-identical to the body so `get > page.md` →
	// edit → `write --content-file page.md` round-trips cleanly; the version
	// header moves to stderr.
	if out != body {
		t.Fatalf("markdown get stdout must equal the body exactly: %q", out)
	}
	if !strings.HasPrefix(stderr, "overview v1 · 总览\n\n") {
		t.Fatalf("markdown get must print the version header on stderr: %q", stderr)
	}
	out, _, _ = executeBaseline(t, "get", baselineTestProject, "--page", "overview", "--revision", "1", "--output", "text")
	if !strings.HasPrefix(out, "overview v1 · 总览\n\n") || !strings.Contains(out, body) {
		t.Fatalf("text get header/body: %q", out)
	}
	out, _, code = executeBaseline(t, "get", baselineTestProject, "--page", "overview", "--output", "json")
	if code != 0 || baselineJSON(t, out)["content_markdown"] != body {
		t.Fatalf("get json: %d %s", code, out)
	}
	if got := calls()[len(calls())-1].Query.Get("with"); got != "links,backlinks,related_issues" {
		t.Fatalf("json get with=%q", got)
	}
}

// ---------- write lifecycle ----------

func TestLabrastroBaselineWriteLifecycle(t *testing.T) {
	file := writeBaselineInput(t, "# 新建正文\n")
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		switch {
		case r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/baseline/pages"):
			if body["title"] != "新页" || body["slug"] != "new-page" || body["parent"] != "overview" || body["after"] != "first" {
				t.Errorf("create body: %+v", body)
			}
			if body["content_markdown"] != "# 新建正文\n" || body["change_summary"] != "初始" {
				t.Errorf("create content body: %+v", body)
			}
			baselineWriteJSON(w, 201, baselineWikiWriteResult("new-page", "新页", 1, "create", "# 新建正文\n", false))
		case r.Method == "PUT" && strings.HasSuffix(r.URL.Path, "/content"):
			if body["delete_section"] == nil && (body["base_revision_number"] != float64(1) || body["content_markdown"] != "# 新建正文\n") {
				t.Errorf("write body: %+v", body)
			}
			if body["delete_section"] != nil && body["content_markdown"] != nil {
				t.Errorf("delete body carries content: %+v", body)
			}
			baselineWriteJSON(w, 200, baselineWikiWriteResult("new-page", "新页", 2, "content", "# 新建正文\n", false))
		case r.Method == "PATCH" && strings.HasSuffix(r.URL.Path, "/baseline/pages/new-page"):
			if _, ok := body["title"]; ok {
				baselineWriteJSON(w, 200, baselineWikiWriteResult("new-page", "改名页", 3, "rename", "# 新建正文\n", false))
				return
			}
			if body["parent"] != "other" || body["after"] != "first" {
				t.Errorf("move body: %+v", body)
			}
			baselineWriteJSON(w, 200, baselineWikiWriteResult("new-page", "改名页", 4, "move", "# 新建正文\n", true))
		case r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/archive"):
			if body["recursive"] != true {
				t.Errorf("archive body: %+v", body)
			}
			baselineWriteJSON(w, 200, map[string]any{"pages": []any{
				baselineWikiWriteResult("new-page", "改名页", 5, "archive", "# 新建正文\n", false),
				baselineWikiWriteResult("child", "子页", 2, "archive", "子正文", false),
			}})
		case r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/restore"):
			if body["parent"] != "new-home" {
				t.Errorf("restore body: %+v", body)
			}
			baselineWriteJSON(w, 200, map[string]any{"pages": []any{
				baselineWikiWriteResult("new-page", "改名页", 6, "restore", "# 新建正文\n", false),
			}})
		case r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/rollback"):
			if body["revision_number"] != float64(2) || body["base_revision_number"] != float64(6) || body["content_only"] != true {
				t.Errorf("rollback body: %+v", body)
			}
			baselineWriteJSON(w, 201, baselineWikiWriteResult("new-page", "改名页", 7, "rollback", "# 新建正文\n", false))
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(404)
		}
	})

	out, stderr, code := executeBaseline(t, "create", baselineTestProject, "--title", "新页", "--slug", "new-page",
		"--parent", "overview", "--after", "first", "--content-file", file, "--summary", "初始")
	if code != 0 || stderr != "" || !strings.Contains(out, "created: new-page v1") {
		t.Fatalf("create: %d %q %q", code, out, stderr)
	}
	out, _, code = executeBaseline(t, "write", baselineTestProject, "--page", "new-page", "--base", "1", "--content-file", file)
	if code != 0 || !strings.Contains(out, "written: new-page v2") || strings.Contains(out, "[rebased]") {
		t.Fatalf("write: %d %q", code, out)
	}
	out, _, code = executeBaseline(t, "rename", baselineTestProject, "--page", "new-page", "--base", "2", "--title", "改名页")
	if code != 0 || !strings.Contains(out, "renamed: new-page v3") {
		t.Fatalf("rename: %d %q", code, out)
	}
	out, _, code = executeBaseline(t, "move", baselineTestProject, "--page", "new-page", "--base", "3", "--parent", "other", "--after", "first")
	if code != 0 || !strings.Contains(out, "moved: new-page v4 (中文摘要) [rebased]") {
		t.Fatalf("move: %d %q", code, out)
	}
	out, _, code = executeBaseline(t, "archive", baselineTestProject, "--page", "new-page", "--base", "4", "--recursive")
	if code != 0 || !strings.Contains(out, "archived: new-page v5") || !strings.Contains(out, "archived: child v2") {
		t.Fatalf("archive: %d %q", code, out)
	}
	out, _, code = executeBaseline(t, "restore", baselineTestProject, "--page", "new-page", "--base", "5", "--parent", "new-home")
	if code != 0 || !strings.Contains(out, "restored: new-page v6") {
		t.Fatalf("restore: %d %q", code, out)
	}
	out, _, code = executeBaseline(t, "rollback", baselineTestProject, "--page", "new-page", "--to", "2", "--base", "6", "--content-only")
	if code != 0 || !strings.Contains(out, "rolled back: new-page v7") {
		t.Fatalf("rollback: %d %q", code, out)
	}
	out, _, code = executeBaseline(t, "write", baselineTestProject, "--page", "new-page", "--base", "7", "--delete-section", "旧节")
	if code != 0 {
		t.Fatalf("delete-section: %d %q", code, out)
	}
	if last := calls()[len(calls())-1]; last.Body["delete_section"] != "旧节" {
		t.Fatalf("delete-section body: %+v", last.Body)
	}
}

func TestLabrastroBaselineConflictExitCode(t *testing.T) {
	file := writeBaselineInput(t, "正文")
	_, _ = serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		w.WriteHeader(409)
		json.NewEncoder(w).Encode(map[string]any{
			"code": "baseline_conflict", "error": "baseline conflict",
			"current": map[string]any{"revision_number": 9, "kind": "content", "change_summary": "别人先写"},
		})
	})
	for _, args := range [][]string{
		{"write", baselineTestProject, "--page", "p", "--base", "1", "--content-file", file},
		{"rename", baselineTestProject, "--page", "p", "--base", "1", "--title", "t"},
		{"move", baselineTestProject, "--page", "p", "--base", "1", "--root"},
		{"archive", baselineTestProject, "--page", "p", "--base", "1"},
		{"rollback", baselineTestProject, "--page", "p", "--to", "1", "--base", "1"},
	} {
		out, stderr, code := executeBaseline(t, args...)
		if code != 3 || out != "" || !strings.Contains(stderr, "conflict") || !strings.Contains(stderr, "--base") {
			t.Fatalf("%v: exit=%d out=%q stderr=%q", args, code, out, stderr)
		}
	}
	// Only baseline_conflict exits 3; any other 409 is an ordinary failure.
	_, _ = serveBaseline(t, func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
		w.WriteHeader(409)
		json.NewEncoder(w).Encode(map[string]any{"code": "baseline_slug_taken", "error": "slug taken"})
	})
	out, stderr, code := executeBaseline(t, "rename", baselineTestProject, "--page", "p", "--base", "1", "--slug", "taken")
	if code != 1 || out != "" || !strings.Contains(stderr, "baseline_slug_taken") {
		t.Fatalf("non-conflict 409: exit=%d out=%q stderr=%q", code, out, stderr)
	}
}

func TestLabrastroBaselineRetiredCommands(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
		t.Error("retired command reached the server")
		w.WriteHeader(500)
	})
	for _, tc := range []struct {
		name string
		args []string
		hint string
	}{
		{"propose", nil, "candidates are retired"},
		{"adopt", nil, "decisions are retired"},
		{"annotations", nil, "annotation batches are retired"},
		{"respond", nil, "annotation batches are retired"},
		// Old invocations carry flags Cobra would reject; parsing is disabled
		// so the migration hint always reaches the caller.
		{"propose", []string{"--chapter", "overview", "--content-file", "x.md"}, "candidates are retired"},
		{"adopt", []string{"--chapter", "overview", "--decision", "approve"}, "decisions are retired"},
		{"annotations", []string{"--batch", "b"}, "annotation batches are retired"},
		{"respond", []string{"--batch", "b", "--response", "r"}, "annotation batches are retired"},
	} {
		args := append([]string{tc.name, baselineTestProject}, tc.args...)
		out, stderr, code := executeBaseline(t, args...)
		if code != 2 || out != "" || !strings.Contains(stderr, "retired") || !strings.Contains(stderr, tc.hint) || !strings.Contains(stderr, "multica project baseline map <project-id>") {
			t.Fatalf("%s %v: exit=%d out=%q stderr=%q", tc.name, tc.args, code, out, stderr)
		}
	}
	if len(calls()) != 0 {
		t.Fatal("retired commands issued requests")
	}
}

// ---------- history / diff / activity / search ----------

func TestLabrastroBaselineHistoryDiffActivitySearch(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/revisions"):
			baselineWriteJSON(w, 200, map[string]any{"revisions": []any{
				baselineWikiRevision("overview", "总览", 2, "content", "正文 v2"),
				baselineWikiRevision("overview", "总览", 1, "create", "正文 v1"),
			}, "has_more": false, "next_before": nil})
		case strings.HasSuffix(r.URL.Path, "/diff"):
			baselineWriteJSON(w, 200, map[string]any{
				"structure": map[string]any{"title": map[string]any{"from": "旧标题", "to": "新标题"}},
				"sections": map[string]any{
					"added":    []any{map[string]any{"title": "新增节"}},
					"modified": []any{},
					"removed":  []any{map[string]any{"title": "删除节"}},
				},
			})
		case strings.HasSuffix(r.URL.Path, "/activity"):
			baselineWriteJSON(w, 200, map[string]any{"items": []any{map[string]any{
				"page_id": baselineTestPageID, "slug": "overview", "title": "总览", "kind": "content",
				"number": 2, "created_at": "2026-11-01T00:00:00Z", "created_by_type": "agent",
				"created_by_id": "90000000-0000-4000-8000-000000000001", "change_summary": "更新正文",
			}}})
		case strings.HasSuffix(r.URL.Path, "/search"):
			if r.URL.Query().Get("q") != "目标" {
				t.Errorf("search q=%q", r.URL.Query().Get("q"))
			}
			baselineWriteJSON(w, 200, map[string]any{"results": []any{map[string]any{
				"page_id": baselineTestPageID, "slug": "overview", "title": "总览",
				"section_title": "目标", "snippet": "……目标……", "match": "section",
			}}})
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			w.WriteHeader(404)
		}
	})
	out, stderr, code := executeBaseline(t, "history", baselineTestProject, "--page", "overview", "--limit", "10", "--before", "3")
	if code != 0 || stderr != "" || !strings.Contains(out, "v2    content") || !strings.Contains(out, "v1    create") {
		t.Fatalf("history: %d %q %q", code, out, stderr)
	}
	last := calls()[len(calls())-1]
	if last.Query.Get("with_content") != "false" || last.Query.Get("limit") != "10" || last.Query.Get("before") != "3" {
		t.Fatalf("history query: %+v", last.Query)
	}

	out, _, code = executeBaseline(t, "diff", baselineTestProject, "--page", "overview", "--from", "1", "--to", "2")
	if code != 0 || !strings.Contains(out, "title: 旧标题 → 新标题") || !strings.Contains(out, "+ 新增节") || !strings.Contains(out, "- 删除节") {
		t.Fatalf("diff: %d %q", code, out)
	}

	out, _, code = executeBaseline(t, "activity", baselineTestProject, "--limit", "5")
	if code != 0 || !strings.Contains(out, "overview v2 content") || !strings.Contains(out, "更新正文") {
		t.Fatalf("activity: %d %q", code, out)
	}

	out, _, code = executeBaseline(t, "search", baselineTestProject, "目标", "--limit", "3")
	if code != 0 || !strings.Contains(out, "[overview#目标] 总览 (section)") || !strings.Contains(out, "……目标……") {
		t.Fatalf("search: %d %q", code, out)
	}
}

// ---------- export ----------

func TestLabrastroBaselineExport(t *testing.T) {
	t.Chdir(t.TempDir())
	_, _ = serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/baseline/tree"):
			baselineWriteJSON(w, 200, baselineWikiTree(
				baselineWikiTreePage("overview", "总览", 1, nil, false),
				baselineWikiTreePage("rules", "规则", 2, nil, false),
				baselineWikiTreePage("sourced", "带来源", 3, nil, false),
				baselineWikiTreePage("gone", "已归档", 1, nil, true),
			))
		case strings.HasSuffix(r.URL.Path, "/baseline/pages/overview"):
			baselineWriteJSON(w, 200, map[string]any{
				"page": baselineWikiPage("overview", "总览", 1), "revision": baselineWikiRevision("overview", "总览", 1, "create", "# 总览正文"),
				"content_markdown": "# 总览正文",
			})
		case strings.HasSuffix(r.URL.Path, "/baseline/pages/rules"):
			baselineWriteJSON(w, 200, map[string]any{
				"page": baselineWikiPage("rules", "规则", 2), "revision": baselineWikiRevision("rules", "规则", 2, "content", "# 规则正文"),
				"content_markdown": "# 规则正文",
			})
		case strings.HasSuffix(r.URL.Path, "/baseline/pages/sourced"):
			sourced := baselineWikiRevision("sourced", "带来源", 3, "content", "# 带来源正文")
			sourced["source_issue_id"] = baselineTestIssueID
			baselineWriteJSON(w, 200, map[string]any{
				"page": baselineWikiPage("sourced", "带来源", 3), "revision": sourced,
				"content_markdown": "# 带来源正文",
			})
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			w.WriteHeader(404)
		}
	})
	dir := filepath.Join(".", "snapshot")
	out, stderr, code := executeBaseline(t, "export", baselineTestProject, "--dir", dir)
	if code != 0 || stderr != "" {
		t.Fatalf("export failed: %d %s %s", code, out, stderr)
	}
	titles := map[string]string{"overview": "总览", "rules": "规则", "sourced": "带来源"}
	for slug, header := range map[string]string{
		"overview": "slug: overview\ntitle: \"总览\"\nrevision: 1\nrevision_at: 2026-11-01T00:00:00Z\nexported_at: ",
		"rules":    "slug: rules\ntitle: \"规则\"\nrevision: 2\nrevision_at: 2026-11-01T00:00:00Z\nexported_at: ",
		"sourced":  "slug: sourced\ntitle: \"带来源\"\nrevision: 3\nsource_issue: " + baselineTestIssueID + "\nrevision_at: 2026-11-01T00:00:00Z\nexported_at: ",
	} {
		body, err := os.ReadFile(filepath.Join(dir, slug+".md"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(string(body), "---\n"+header) || !strings.HasSuffix(string(body), "\n---\n\n# "+titles[slug]+"正文\n") {
			t.Fatalf("exported %s: %s", slug, body)
		}
		if slug != "sourced" && strings.Contains(string(body), "source_issue") {
			t.Fatalf("exported %s must omit source_issue when unset: %s", slug, body)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "gone.md")); err == nil {
		t.Fatal("archived page exported")
	}

	out, _, code = executeBaseline(t, "export", baselineTestProject, "--single-file", "ALL.md")
	if code != 0 {
		t.Fatalf("single-file export: %d %s", code, out)
	}
	combined, _ := os.ReadFile("ALL.md")
	if strings.Count(string(combined), "slug: overview") != 1 || !strings.Contains(string(combined), "# 规则正文") {
		t.Fatalf("single-file export: %s", combined)
	}
}

// ---------- --source-issue resolution ----------

func TestLabrastroBaselineSourceIssueResolution(t *testing.T) {
	file := writeBaselineInput(t, "正文")
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch {
		case r.URL.Path == "/api/issues/OL-42":
			baselineWriteJSON(w, 200, map[string]any{"id": baselineTestIssueID, "identifier": "OL-42", "title": "来源"})
		case r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/baseline/pages"):
			baselineWriteJSON(w, 201, baselineWikiWriteResult("src", "来源页", 1, "create", "正文", false))
		case r.Method == "PUT":
			baselineWriteJSON(w, 200, baselineWikiWriteResult("src", "来源页", 2, "content", "正文", false))
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(404)
		}
	})
	_, stderr, code := executeBaseline(t, "create", baselineTestProject, "--title", "来源页", "--slug", "src",
		"--content-file", file, "--source-issue", "OL-42")
	if code != 0 || stderr != "" {
		t.Fatalf("create with OL ref: %d %s", code, stderr)
	}
	var createBody map[string]any
	for _, call := range calls() {
		if call.Method == "POST" {
			createBody = call.Body
		}
	}
	if createBody == nil || createBody["source_issue_id"] != baselineTestIssueID {
		t.Fatalf("source issue not resolved to UUID: %+v", createBody)
	}

	uuidFile := writeBaselineInput(t, "正文")
	_, stderr, code = executeBaseline(t, "write", baselineTestProject, "--page", "src", "--base", "1",
		"--content-file", uuidFile, "--source-issue", baselineTestIssueID)
	if code != 0 || stderr != "" {
		t.Fatalf("write with UUID ref: %d %s", code, stderr)
	}
	found := false
	for _, call := range calls() {
		if call.Method == "PUT" && call.Body["source_issue_id"] == baselineTestIssueID {
			found = true
		}
	}
	if !found {
		t.Fatal("UUID source issue not passed through")
	}
}

// ---------- malformed responses ----------

func TestLabrastroBaselineMalformedResponses(t *testing.T) {
	for _, tc := range []struct {
		response map[string]any
		args     []string
	}{
		{map[string]any{"revisions": "nope"}, []string{"history", baselineTestProject, "--page", "p"}},
		{map[string]any{"items": "nope"}, []string{"activity", baselineTestProject}},
		{map[string]any{"results": "nope"}, []string{"search", baselineTestProject, "needle"}},
		{map[string]any{"pages": "nope"}, []string{"tree", baselineTestProject}},
	} {
		t.Run(fmt.Sprint(tc.response, tc.args[0]), func(t *testing.T) {
			_, _ = serveBaseline(t, func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
				json.NewEncoder(w).Encode(tc.response)
			})
			out, _, code := executeBaseline(t, tc.args...)
			if code != 1 || out != "" {
				t.Fatalf("%v: malformed response reported success: %d %q", tc.args, code, out)
			}
		})
	}
}

func TestLabrastroBaselineRegistration(t *testing.T) {
	for _, action := range []string{"tree", "map", "impact", "get", "create", "write", "rename", "move", "archive", "restore", "history", "diff", "rollback", "activity", "search", "export", "import", "propose", "adopt", "annotations", "respond"} {
		root := &cobra.Command{Use: "multica"}
		project := &cobra.Command{Use: "project"}
		project.AddCommand(newLabrastroProjectBaselineCmd())
		root.AddCommand(project)
		cmd, _, err := root.Find([]string{"project", "baseline", action})
		if err != nil || cmd.Name() != action || cmd.Short == "" {
			t.Fatalf("%s is not registered", action)
		}
	}
}

func TestLabrastroBaselineNavigation(t *testing.T) {
	big := strings.Repeat("x", 24577)
	small := strings.Repeat("x", 24576)
	mapPage := map[string]any{"id": "root", "slug": "overview", "title": "Overview", "current_revision_number": 1, "depth": 1, "map": map[string]any{"bytes": len(big), "tokens": 6145, "summary": "Summary", "sections": []map[string]any{{"anchor": "A", "title": "A", "level": 2, "bytes": 24577, "summary": "Rule.", "links": []any{map[string]any{"raw": "target#Rule"}}}}}}
	contextData := map[string]any{"breadcrumbs": []string{"root", "parent"}, "outlinks": []any{map[string]any{"slug": "target", "anchor": "Rule", "summary": "Target rule."}, map[string]any{"slug": "plain", "summary": "Plain rule."}}, "backlinks": []any{map[string]any{"slug": "caller", "source_anchor": "Caller", "snippet": "Calls here."}}, "source_issues": []any{map[string]any{"identifier": "OL-7", "title": "Work", "change_summary": "Changed rule."}}, "open_threads": 1, "first_comment": "Review!"}
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/baseline/map"):
			if r.URL.Query().Get("page") == "" {
				child := map[string]any{"id": "child", "parent_id": "root", "slug": "child", "title": "Child", "depth": 2, "current_revision_number": 2, "map": map[string]any{"sections": []any{map[string]any{"title": "Child H2", "level": 2}}}}
				baselineWriteJSON(w, 200, map[string]any{"pages": []any{child, mapPage}})
			} else {
				baselineWriteJSON(w, 200, map[string]any{"pages": []any{mapPage}})
			}
		case strings.HasSuffix(r.URL.Path, "/baseline/impact"):
			baselineWriteJSON(w, 200, map[string]any{"impact": []any{map[string]any{"slug": "caller", "section": "Caller", "depth": 1, "via": "overview"}}, "open_threads": 2, "related_issues": []any{map[string]any{"identifier": "OL-7", "title": "Work"}}})
		case strings.HasSuffix(r.URL.Path, "/baseline/pages/overview"):
			if r.URL.Query().Get("navigation") == "true" {
				baselineWriteJSON(w, 200, map[string]any{"navigation": mapPage})
				return
			}
			if sections := r.URL.Query()["section"]; len(sections) > 0 {
				if len(sections) != 2 || sections[0] != "A" || sections[1] != "B" {
					t.Errorf("sections=%v", sections)
				}
				baselineWriteJSON(w, 200, map[string]any{"page": baselineWikiPage("overview", "Overview", 1), "revision": baselineWikiRevision("overview", "Overview", 1, "create", ""), "sections": []any{map[string]any{"title": "A", "content_markdown": "## A\nOne."}, map[string]any{"title": "B", "content_markdown": "## B\nTwo."}}, "context": contextData})
				return
			}
			baselineWriteJSON(w, 200, map[string]any{"page": baselineWikiPage("overview", "Overview", 1), "revision": baselineWikiRevision("overview", "Overview", 1, "create", big), "content_markdown": big, "context": contextData})
		case strings.HasSuffix(r.URL.Path, "/baseline/pages/small"):
			baselineWriteJSON(w, 200, map[string]any{"page": baselineWikiPage("small", "Small", 1), "revision": baselineWikiRevision("small", "Small", 1, "create", small), "content_markdown": small})
		default:
			t.Errorf("unexpected request: %s", r.URL.Path)
			w.WriteHeader(404)
		}
	})
	assertContext := func(want string) {
		t.Helper()
		if got := calls()[len(calls())-1].Query.Get("context"); got != want {
			t.Fatalf("context=%q, want %q", got, want)
		}
	}
	out, _, code := executeBaseline(t, "get", baselineTestProject, "--page", "overview")
	if code != 0 || !strings.Contains(out, "24 KiB") || !strings.Contains(out, "Rule.") || strings.Contains(out, big) {
		t.Fatalf("automatic map: %d %q", code, out)
	}
	assertContext("true")
	out, _, code = executeBaseline(t, "get", baselineTestProject, "--page", "small")
	if code != 0 || !strings.Contains(out, small) {
		t.Fatal("boundary page was folded")
	}
	out, _, code = executeBaseline(t, "get", baselineTestProject, "--page", "overview", "--full")
	if code != 0 || !strings.Contains(out, big) {
		t.Fatal("--full lost content")
	}
	out, _, code = executeBaseline(t, "get", baselineTestProject, "--page", "overview", "--output", "markdown")
	if code != 0 || out != big {
		t.Fatal("markdown no longer exact")
	}
	assertContext("")
	out, _, code = executeBaseline(t, "get", baselineTestProject, "--page", "overview", "--output", "json")
	if code != 0 || baselineJSON(t, out)["content_markdown"] != big {
		t.Fatal("JSON lost full body")
	}
	assertContext("true")
	out, _, code = executeBaseline(t, "get", baselineTestProject, "--page", "overview", "--section", "A", "--section", "B")
	if code != 0 || !strings.Contains(out, "One.") || !strings.Contains(out, "Two.") || !strings.Contains(out, "Review!") {
		t.Fatalf("batch get: %d %s", code, out)
	}
	assertContext("true")
	for _, want := range []string{"Path: root / parent", "→ [[target#Rule]] Target rule.", "→ [[plain]] Plain rule.", "← caller § Caller: Calls here.", "OL-7 Work: Changed rule.", "Open threads: 1 — Review!"} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing context %q in %s", want, out)
		}
	}
	out, _, code = executeBaseline(t, "map", baselineTestProject, "--page", "overview")
	if code != 0 || !strings.Contains(out, "A [24577 B / ~0 tok] Rule.") || !strings.Contains(out, "→ [[target#Rule]]") {
		t.Fatalf("map: %d %s", code, out)
	}
	out, _, code = executeBaseline(t, "map", baselineTestProject)
	root, child := strings.Index(out, "overview v1"), strings.Index(out, "  child v2")
	if code != 0 || root < 0 || child <= root || !strings.Contains(out, "  A\n") || !strings.Contains(out, "Child H2") {
		t.Fatalf("project map: %d %s", code, out)
	}
	out, _, code = executeBaseline(t, "impact", baselineTestProject, "--page", "overview", "--depth", "1")
	if code != 0 || !strings.Contains(out, "caller") || !strings.Contains(out, "OL-7") {
		t.Fatalf("impact: %d %s", code, out)
	}
	if got := calls()[len(calls())-1].Query.Get("depth"); got != "1" {
		t.Fatalf("depth=%s", got)
	}
}

func TestLabrastroBaselineVaultTransport(t *testing.T) {
	t.Chdir(t.TempDir())
	var archive bytes.Buffer
	z := zip.NewWriter(&archive)
	entry, err := z.Create("Handbook.md")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(entry, "# Handbook"); err != nil {
		t.Fatal(err)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/export.zip"):
			w.Header().Set("Content-Type", "application/zip")
			w.Write(archive.Bytes())
		case strings.HasSuffix(r.URL.Path, "/baseline/import"):
			switch r.FormValue("change_summary") {
			case "Rejected summary":
				baselineWriteJSON(w, 422, map[string]any{"code": "invalid_request", "error": "change summary exceeds 500 characters"})
				return
			case "Vault conflict":
				baselineWriteJSON(w, 422, map[string]any{
					"ok": false, "summary": map[string]int{},
					"errors": []map[string]string{{"code": "baseline_import_conflict", "path": "Handbook.md", "message": "Duplicate page"}},
				})
				return
			}

			file, _, err := r.FormFile("file")
			if err != nil {
				t.Error(err)
				return
			}
			data, err := io.ReadAll(file)
			file.Close()
			if err != nil || !bytes.Equal(data, archive.Bytes()) || r.FormValue("change_summary") != "Local edits" {
				t.Errorf("wrong Vault multipart content or summary: %v", err)
			}
			baselineWriteJSON(w, 200, map[string]any{"ok": true, "dry_run": true, "summary": map[string]int{"create_count": 1}})
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(404)
		}
	})
	if _, stderr, code := executeBaseline(t, "export", baselineTestProject, "--format", "obsidian", "--zip", "vault.zip"); code != 0 {
		t.Fatalf("export failed: %d %s", code, stderr)
	}
	stdout, stderr, code := executeBaseline(t, "import", baselineTestProject, "--zip", "vault.zip", "--dry-run", "--summary", "Local edits", "--output", "json")
	if code != 0 || !strings.Contains(stdout, `"create_count":1`) {
		t.Fatalf("import preview failed: %d %s %s", code, stdout, stderr)
	}
	recorded := calls()
	if len(recorded) != 2 || recorded[1].Query.Get("dry_run") != "true" {
		t.Fatalf("wrong Vault request sequence: %+v", recorded)
	}

	stdout, stderr, code = executeBaseline(t, "import", baselineTestProject, "--zip", "vault.zip", "--summary", "Rejected summary", "--output", "json")
	if code != 2 || stdout != "" || !strings.Contains(stderr, "invalid_request") || !strings.Contains(stderr, "change summary exceeds 500 characters") {
		t.Fatalf("ordinary 422 lost its diagnostic: %d %q %q", code, stdout, stderr)
	}
	stdout, stderr, code = executeBaseline(t, "import", baselineTestProject, "--zip", "vault.zip", "--summary", "Vault conflict", "--output", "json")
	if code != 2 || !strings.Contains(stdout, "baseline_import_conflict") || !strings.Contains(stderr, "Vault import validation failed") {
		t.Fatalf("Vault 422 lost structured diagnostics: %d %q %q", code, stdout, stderr)
	}
}
