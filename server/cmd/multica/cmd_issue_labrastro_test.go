package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
)

func TestRunIssueCreateRewritesInlineRelativeAttachmentWithoutDuplicating(t *testing.T) {
	t.Chdir(t.TempDir())
	srv := newIssueCreateAttachmentServer(t)

	descFile := "desc.md"
	rawDesc := "Step 1\n\n![step 1](shot\\(1\\).png \"say \\\"hi\\\"\")\n\n![step 2](a&amp;b.png)\n\nStep 2"
	if err := os.WriteFile(descFile, []byte(rawDesc), 0o600); err != nil {
		t.Fatal(err)
	}

	cmd := newIssueCreateTestCmd()
	_ = cmd.Flags().Set("title", "Inline relative image")
	_ = cmd.Flags().Set("description-file", descFile)
	_ = cmd.Flags().Set("attachment", writeIssueCreateAttachment(t, "shot(1).png"))
	_ = cmd.Flags().Set("attachment", writeIssueCreateAttachment(t, "a&b.png"))
	if err := runIssueCreate(cmd, nil); err != nil {
		t.Fatalf("runIssueCreate: %v", err)
	}

	desc, _ := srv.createBody["description"].(string)
	want := "Step 1\n\n![step 1](https://api.example/api/attachments/att-1/download \"say \\\"hi\\\"\")\n\n![step 2](https://api.example/api/attachments/att-2/download)\n\nStep 2"
	if desc != want {
		t.Fatalf("description = %q, want %q", desc, want)
	}
}

func TestRunIssueCommentAddRewritesInlineRelativeAttachmentReferences(t *testing.T) {
	const issueID = "11111111-1111-4111-8111-111111111111"
	var postedContent string
	var uploadCount int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/issues/"+issueID:
			_ = json.NewEncoder(w).Encode(map[string]any{"id": issueID, "identifier": "TST-1"})
		case r.Method == http.MethodPost && r.URL.Path == "/api/upload-file":
			uploadCount++
			_, header, err := r.FormFile("file")
			if err != nil {
				t.Fatalf("FormFile: %v", err)
			}
			id := fmt.Sprintf("att-%d", uploadCount)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":           id,
				"filename":     header.Filename,
				"markdown_url": "https://api.example/api/attachments/" + id + "/download",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/issues/"+issueID+"/comments":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatalf("decode comment body: %v", err)
			}
			postedContent, _ = body["content"].(string)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "comment-1"})
		default:
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)
	t.Setenv("MULTICA_TOKEN", "mat_test-token")

	t.Chdir(t.TempDir())
	if err := os.WriteFile("s-fail.png", []byte("png"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir("sub", 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join("sub", "run.log"), []byte("log"), 0o600); err != nil {
		t.Fatal(err)
	}

	cmd := newIssueCommentAddTestCmd()
	_ = cmd.Flags().Set("content", "Inline: ![shot](s-fail.png)\n\nCode: `![code](s-fail.png)`\n\n!file[run.log](./sub/run.log)")
	_ = cmd.Flags().Set("attachment", "s-fail.png")
	_ = cmd.Flags().Set("attachment", "./sub/run.log")
	if err := runIssueCommentAdd(cmd, []string{issueID}); err != nil {
		t.Fatalf("runIssueCommentAdd: %v", err)
	}

	want := "Inline: ![shot](https://api.example/api/attachments/att-1/download)\n\nCode: `![code](s-fail.png)`\n\n!file[run.log](https://api.example/api/attachments/att-2/download)"
	if postedContent != want {
		t.Fatalf("postedContent = %q, want %q", postedContent, want)
	}
}

func TestRunIssueCommentListFlagGuardsBeforeCredentials(t *testing.T) {
	t.Setenv("MULTICA_AGENT_ID", "test-agent")
	t.Setenv("MULTICA_TOKEN", "invalid-task-token")
	cmd := newIssueCommentListTestCmd()
	if err := cmd.Flags().Set("recent", "0"); err != nil {
		t.Fatal(err)
	}
	if err := runIssueCommentList(cmd, []string{"MUL-1"}); err == nil || err.Error() != "--recent must be a positive integer" {
		t.Fatalf("expected local flag error before credential lookup, got %v", err)
	}
}

func TestRunIssueUpdateRewritesInlineRelativeAttachmentWithoutDuplicating(t *testing.T) {
	const issueID = "11111111-1111-4111-8111-111111111111"
	const attachmentID = "22222222-2222-4222-8222-222222222222"

	t.Run("rewrites inline reference in provided description", func(t *testing.T) {
		t.Chdir(t.TempDir())
		path := writeIssueCreateAttachment(t, "revised(1).png")
		descFile := "desc.md"
		if err := os.WriteFile(descFile, []byte("Before\n\n![revised](revised\\(1\\).png \"say \\\"hi\\\"\")\n\nAfter"), 0o600); err != nil {
			t.Fatal(err)
		}
		var body map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/upload-file":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"id": attachmentID, "filename": "revised(1).png", "content_type": "image/png",
					"markdown_url": "https://api.example/api/attachments/" + attachmentID + "/download",
				})
			case "/api/issues/" + issueID:
				if r.Method == http.MethodGet {
					t.Error("description GET must be skipped when --description-file is provided")
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Errorf("decode update: %v", err)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"id": issueID, "title": "Updated"})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()
		setCLITestServerEnv(t, srv.URL)

		cmd := newIssueUpdateTestCmd()
		_ = cmd.Flags().Set("attachment", path)
		_ = cmd.Flags().Set("description-file", descFile)
		if err := runIssueUpdate(cmd, []string{issueID}); err != nil {
			t.Fatalf("runIssueUpdate: %v", err)
		}
		got, _ := body["description"].(string)
		want := "Before\n\n![revised](https://api.example/api/attachments/" + attachmentID + "/download \"say \\\"hi\\\"\")\n\nAfter"
		if got != want {
			t.Fatalf("description = %q, want %q", got, want)
		}
	})

	t.Run("rewrites inline reference in fetched existing description", func(t *testing.T) {
		t.Chdir(t.TempDir())
		path := writeIssueCreateAttachment(t, "revised.png")
		var body map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/upload-file":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"id": attachmentID, "filename": "revised.png", "content_type": "image/png",
					"markdown_url": "https://api.example/api/attachments/" + attachmentID + "/download",
				})
			case "/api/issues/" + issueID:
				if r.Method == http.MethodGet {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"description": "Existing intro\n\n![existing](revised.png)\n\nExisting outro",
					})
					return
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Errorf("decode update: %v", err)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"id": issueID, "title": "Updated"})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()
		setCLITestServerEnv(t, srv.URL)

		cmd := newIssueUpdateTestCmd()
		_ = cmd.Flags().Set("attachment", path)
		if err := runIssueUpdate(cmd, []string{issueID}); err != nil {
			t.Fatalf("runIssueUpdate: %v", err)
		}
		got, _ := body["description"].(string)
		want := "Existing intro\n\n![existing](https://api.example/api/attachments/" + attachmentID + "/download)\n\nExisting outro"
		if got != want {
			t.Fatalf("description = %q, want %q", got, want)
		}
	})
}

func TestRunIssueSearchSendsExpectedParams(t *testing.T) {
	chdirWithDaemonTaskMarker(t)
	const projectUUID = "33333333-3333-4333-8333-333333333333"
	var gotQuery url.Values
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/issues/search" {
			t.Fatalf("path = %q, want /api/issues/search", r.URL.Path)
		}
		gotQuery = r.URL.Query()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issues":   []any{},
			"has_more": true,
		})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)
	t.Setenv("MULTICA_TOKEN", "mat_test-token")

	cmd := newIssueSearchTestCmd()
	_ = cmd.Flags().Set("project", projectUUID)
	_ = cmd.Flags().Set("scope", "title_desc")
	_ = cmd.Flags().Set("include-closed", "true")
	_ = cmd.Flags().Set("limit", "5")
	_ = cmd.Flags().Set("offset", "10")
	stderr := captureStderr(t)
	defer stderr.restore()
	out, err := captureStdout(t, func() error {
		return runIssueSearch(cmd, []string{"needle"})
	})
	if err != nil {
		t.Fatalf("runIssueSearch: %v", err)
	}

	if gotQuery.Get("q") != "needle" {
		t.Fatalf("q = %q", gotQuery.Get("q"))
	}
	if gotQuery.Get("include_closed") != "true" {
		t.Fatalf("include_closed = %q, want true when --include-closed is set", gotQuery.Get("include_closed"))
	}
	if gotQuery.Get("project_id") != projectUUID {
		t.Fatalf("project_id = %q", gotQuery.Get("project_id"))
	}
	if gotQuery.Get("scope") != "title_desc" {
		t.Fatalf("scope = %q", gotQuery.Get("scope"))
	}
	if gotQuery.Get("limit") != "5" || gotQuery.Get("offset") != "10" {
		t.Fatalf("limit/offset = %q/%q", gotQuery.Get("limit"), gotQuery.Get("offset"))
	}

	var payload map[string]any
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatalf("decode stdout JSON: %v", err)
	}
	if payload["has_more"] != true {
		t.Fatalf("has_more = %#v, want true", payload["has_more"])
	}
	if _, ok := payload["issues"]; !ok {
		t.Fatalf("stdout JSON missing issues: %#v", payload)
	}
}

func TestRunIssueSearchDefaultOmitsIncludeClosedAndScope(t *testing.T) {
	chdirWithDaemonTaskMarker(t)
	var gotQuery url.Values
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotQuery = r.URL.Query()
		_ = json.NewEncoder(w).Encode(map[string]any{"issues": []any{}, "has_more": false})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)
	t.Setenv("MULTICA_TOKEN", "mat_test-token")

	cmd := newIssueSearchTestCmd()
	// Default scope and default include-closed=false must not be sent explicitly.
	_ = cmd.Flags().Set("output", "table")
	if _, err := captureStdout(t, func() error {
		return runIssueSearch(cmd, []string{"needle"})
	}); err != nil {
		t.Fatalf("runIssueSearch: %v", err)
	}
	if gotQuery.Get("include_closed") != "" {
		t.Fatalf("include_closed = %q, want absent by default", gotQuery.Get("include_closed"))
	}
	if gotQuery.Get("scope") != "" {
		t.Fatalf("scope = %q, want absent for default all", gotQuery.Get("scope"))
	}
}

func TestRunIssueSearchRejectsInvalidScope(t *testing.T) {
	chdirWithDaemonTaskMarker(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Fatal("server must not be called for an invalid scope")
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)
	t.Setenv("MULTICA_TOKEN", "mat_test-token")

	cmd := newIssueSearchTestCmd()
	_ = cmd.Flags().Set("scope", "bogus")
	if err := runIssueSearch(cmd, []string{"needle"}); err == nil {
		t.Fatal("runIssueSearch accepted an invalid --scope")
	}
}

// The server caps a search page at 50 even when a larger --limit is sent; the
// JSON envelope must echo the effective limit so offset += limit paging does
// not skip issues (OL-458 first review #4).
func TestRunIssueSearchJSONEchoesEffectiveLimit(t *testing.T) {
	chdirWithDaemonTaskMarker(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The clamp happens before the request, so the wire carries the
		// effective page size, not the oversized request.
		if got := r.URL.Query().Get("limit"); got != "50" {
			t.Errorf("limit query = %q, want the effective 50", got)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"issues": []any{}, "has_more": true})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)
	t.Setenv("MULTICA_TOKEN", "mat_test-token")

	cmd := newIssueSearchTestCmd()
	_ = cmd.Flags().Set("limit", "100")
	out, err := captureStdout(t, func() error {
		return runIssueSearch(cmd, []string{"needle"})
	})
	if err != nil {
		t.Fatalf("runIssueSearch: %v", err)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatalf("decode stdout JSON: %v", err)
	}
	if got, ok := payload["limit"].(float64); !ok || int(got) != 50 {
		t.Fatalf("limit echo = %#v, want 50 (the server-side page cap)", payload["limit"])
	}
}
