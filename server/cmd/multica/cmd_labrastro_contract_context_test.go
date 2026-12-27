package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestIssueBaselineContext(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/api/issues/"+testIssueUUID+"/contract-context" || r.URL.Query().Get("preview") != "true" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"preview":{"text":"current preview"},"receipts":[{"issue_project_id":"original-project","task_id":"run-1","trigger_phase":"resume","workflow_step":"qa","snapshot_sha256":"digest","omitted_clauses":[{"section_anchor":"BR-4","target_clause_version_id":"v-id"}]}]}`))
	}))
	defer srv.Close()
	t.Setenv("MULTICA_SERVER_URL", srv.URL)
	t.Setenv("MULTICA_WORKSPACE_ID", "ws-1")
	t.Setenv("MULTICA_TOKEN", "test-token")
	cmd, _, err := issueCmd.Find([]string{"baseline", "context"})
	if err != nil || cmd.Name() != "context" {
		t.Fatalf("context command missing: %v", err)
	}
	var out bytes.Buffer
	cmd.SetOut(&out)
	defer cmd.SetOut(nil)
	defer cmd.Flags().Set("output", "text")
	for _, format := range []string{"text", "table", "json"} {
		out.Reset()
		if err := cmd.Flags().Set("output", format); err != nil {
			t.Fatal(err)
		}
		if err := cmd.RunE(cmd, []string{testIssueUUID}); err != nil {
			t.Fatal(err)
		}
		if json.Valid(out.Bytes()) != (format == "json") {
			t.Fatalf("unexpected %s format: %s", format, out.String())
		}
		for _, want := range []string{"current preview", "original-project", "run-1", "resume", "qa", "digest", "omitted", "BR-4", "v-id"} {
			if !strings.Contains(out.String(), want) {
				t.Fatalf("missing %q in %s", want, out.String())
			}
		}
	}
}
