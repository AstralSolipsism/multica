package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestIssueBaselineBindResolvesClauseAndRevision(t *testing.T) {
	var posted map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/issues/"+testIssueUUID:
			_ = json.NewEncoder(w).Encode(map[string]any{"id": testIssueUUID, "project_id": "project-1"})
		case r.Method == http.MethodGet && r.URL.Path == "/api/projects/project-1/baseline/clauses":
			_ = json.NewEncoder(w).Encode([]any{map[string]any{
				"id": "clause-1", "clause_key": "BR-1", "title": "Rule",
				"versions": []any{map[string]any{"id": "version-2", "revision_number": 2, "version_state": "effective"}},
			}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/issues/"+testIssueUUID+"/baseline-bindings":
			if err := json.NewDecoder(r.Body).Decode(&posted); err != nil {
				t.Error(err)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "binding-1"})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MULTICA_SERVER_URL", srv.URL)
	t.Setenv("MULTICA_WORKSPACE_ID", "ws-1")
	t.Setenv("MULTICA_TOKEN", "test-token")
	root := newIssueBaselineCmd()
	cmd, _, err := root.Find([]string{"bind"})
	if err != nil {
		t.Fatal(err)
	}
	for key, value := range map[string]string{"output": "json", "clause": "BR-1", "relation": "verifies", "target-version": "v2"} {
		if err = cmd.Flags().Set(key, value); err != nil {
			t.Fatal(err)
		}
	}
	var out bytes.Buffer
	cmd.SetOut(&out)
	if err = runIssueBaseline(cmd, []string{testIssueUUID}); err != nil {
		t.Fatal(err)
	}
	if posted["project_id"] != "project-1" || posted["clause_id"] != "clause-1" || posted["relation_kind"] != "verifies" || posted["target_clause_version_id"] != "version-2" {
		t.Fatalf("wrong bind body: %+v", posted)
	}
	var response map[string]any
	if err = json.Unmarshal(out.Bytes(), &response); err != nil || response["id"] != "binding-1" {
		t.Fatalf("wrong JSON output %q: %v", out.String(), err)
	}
}
