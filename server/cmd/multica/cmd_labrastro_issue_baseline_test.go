package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestIssueBaselineBindResolvesHistoricalClauseRevision(t *testing.T) {
	var posted map[string]any
	conflict := "engineering_disabled"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/issues/"+testIssueUUID:
			_ = json.NewEncoder(w).Encode(map[string]any{"id": testIssueUUID, "project_id": "project-1"})
		case r.Method == http.MethodGet && r.URL.Path == "/api/projects/project-1/baseline/clauses":
			if r.URL.Query().Get("include_history") != "true" {
				t.Error("bind did not request historical revisions")
			}
			_ = json.NewEncoder(w).Encode([]any{map[string]any{
				"id": "clause-1", "clause_key": "BR-1", "title": "Rule",
				"versions": []any{
					map[string]any{"id": "version-4", "revision_number": 4, "version_state": "effective"},
					map[string]any{"id": "version-3", "revision_number": 3, "version_state": "superseded"},
				},
			}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/issues/"+testIssueUUID+"/baseline-bindings":
			if posted != nil {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]string{"code": conflict})
				return
			}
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
	for key, value := range map[string]string{"output": "json", "clause": "BR-1", "relation": "verifies", "target-version": "v3"} {
		if err = cmd.Flags().Set(key, value); err != nil {
			t.Fatal(err)
		}
	}
	var out bytes.Buffer
	cmd.SetOut(&out)
	if err = runIssueBaseline(cmd, []string{testIssueUUID}); err != nil {
		t.Fatal(err)
	}
	if posted["project_id"] != "project-1" || posted["clause_id"] != "clause-1" || posted["relation_kind"] != "verifies" || posted["target_clause_version_id"] != "version-3" {
		t.Fatalf("wrong bind body: %+v", posted)
	}
	var response map[string]any
	if err = json.Unmarshal(out.Bytes(), &response); err != nil || response["id"] != "binding-1" {
		t.Fatalf("wrong JSON output %q: %v", out.String(), err)
	}
	for code, guidance := range map[string]string{"engineering_disabled": "both", "baseline_binding_historical": "new issue"} {
		conflict = code
		err = runIssueBaseline(cmd, []string{testIssueUUID})
		if labrastroBaselineExitCode(cmd, err) != 1 || !strings.Contains(err.Error(), code) || !strings.Contains(err.Error(), guidance) {
			t.Fatalf("missing binding guidance for %s: %v", code, err)
		}
	}
}

func TestIssueBaselineRejectsUnsupportedOutputBeforeRequests(t *testing.T) {
	for _, name := range []string{"list", "bind", "unbind", "context"} {
		cmd, _, err := issueCmd.Find([]string{"baseline", name})
		if err != nil || cmd.Name() != name {
			t.Fatalf("missing command %s: %v", name, err)
		}
		output := cmd.Flags().Lookup("output")
		defer output.Value.Set(output.Value.String())
		if err := output.Value.Set("yaml"); err != nil {
			t.Fatal(err)
		}
		err = cmd.RunE(cmd, []string{testIssueUUID})
		if labrastroBaselineExitCode(cmd, err) != 2 || !strings.Contains(err.Error(), "unsupported --output") {
			t.Fatalf("%s accepted invalid output or returned wrong error: %v", name, err)
		}
	}
}

func TestIssueBaselineListSeparatesDeliveryHistory(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/issues/"+testIssueUUID+"/baseline-bindings" {
			http.NotFound(w, r)
			return
		}
		w.Write([]byte(`{"items":[
			{"origin":"clause_binding","id":"a","historical":true,"issue_project_id":"original","relation_kind":"changes","clause_key":"BR-4","title":"Rule","target_clause_version_id":"target","basis":{"revision_number":1},"target":{"revision_number":2}},
			{"origin":"clause_binding","id":"b","relation_kind":"verifies","clause_key":"BR-5","title":"Proof","target_clause_version_id":"proof"}
		],"restricted_count":1}`))
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MULTICA_SERVER_URL", srv.URL)
	t.Setenv("MULTICA_WORKSPACE_ID", "ws-1")
	t.Setenv("MULTICA_TOKEN", "test-token")
	cmd, _, err := newIssueBaselineCmd().Find([]string{"list"})
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	cmd.SetOut(&out)
	if err := runIssueBaseline(cmd, []string{testIssueUUID}); err != nil {
		t.Fatal(err)
	}
	if out.String() != "a changes BR-4 Rule target [historical] project=original basis=v1 target=v2\nb verifies BR-5 Proof proof\n1 restricted reference(s)\n" {
		t.Fatalf("unexpected list output: %q", out.String())
	}
}

func TestIssueBaselineVersionIDAcceptsUUID(t *testing.T) {
	const id = "01a2b039-64aa-7c6f-9cd2-d36854ab24b5"
	got, err := issueBaselineVersionID(id, issueBaselineCLIClause{})
	if err != nil || got != id {
		t.Fatalf("UUID resolution = %q, %v", got, err)
	}
}

func TestIssueBaselineUnbindUsesExistingAuthorizedBindings(t *testing.T) {
	binding := func(id, clauseID string) map[string]any {
		return map[string]any{
			"origin": "clause_binding", "id": id, "target_project_id": "project-1",
			"clause_id": clauseID, "clause_key": "BR-1", "relation_kind": "follows",
			"target_clause_version_id": "version-3",
			"target":                   map[string]any{"id": "version-3", "revision_number": 3, "version_state": "superseded"},
		}
	}
	for _, tc := range []struct {
		name     string
		items    []any
		wantErr  string
		disabled bool
	}{
		{name: "retired historical binding", items: []any{binding("binding-1", "clause-1")}},
		{name: "disabled at delete", items: []any{binding("binding-1", "clause-1")}, disabled: true},
		{name: "same key remains ambiguous", items: []any{binding("binding-1", "clause-1"), binding("binding-2", "clause-2")}, wantErr: "ambiguous"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			deleted := false
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/api/issues/"+testIssueUUID:
					_ = json.NewEncoder(w).Encode(map[string]any{"id": testIssueUUID, "project_id": "project-1"})
				case r.Method == http.MethodGet && r.URL.Path == "/api/issues/"+testIssueUUID+"/baseline-bindings":
					_ = json.NewEncoder(w).Encode(map[string]any{"items": tc.items})
				case r.Method == http.MethodDelete && r.URL.Path == "/api/issues/"+testIssueUUID+"/baseline-bindings/binding-1":
					if tc.disabled {
						w.WriteHeader(http.StatusConflict)
						_, _ = w.Write([]byte(`{"code":"engineering_disabled"}`))
						return
					}
					deleted = true
					w.WriteHeader(http.StatusNoContent)
				default:
					if strings.HasSuffix(r.URL.Path, "/baseline/clauses") {
						t.Error("unbind resolved the active clause list")
					}
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(srv.Close)
			t.Setenv("MULTICA_SERVER_URL", srv.URL)
			t.Setenv("MULTICA_WORKSPACE_ID", "ws-1")
			t.Setenv("MULTICA_TOKEN", "test-token")
			root := newIssueBaselineCmd()
			cmd, _, err := root.Find([]string{"unbind"})
			if err != nil {
				t.Fatal(err)
			}
			for key, value := range map[string]string{"output": "json", "clause": "BR-1", "relation": "follows", "target-version": "v3"} {
				if err = cmd.Flags().Set(key, value); err != nil {
					t.Fatal(err)
				}
			}
			var out bytes.Buffer
			cmd.SetOut(&out)
			err = runIssueBaseline(cmd, []string{testIssueUUID})
			if tc.disabled {
				if labrastroBaselineExitCode(cmd, err) != 1 || !strings.Contains(err.Error(), "engineering_disabled") || !strings.Contains(err.Error(), "both") || out.Len() != 0 {
					t.Fatalf("missing unbind guidance: %v, output=%q", err, out.String())
				}
				return
			}
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) || deleted {
					t.Fatalf("ambiguous unbind err=%v deleted=%v", err, deleted)
				}
				return
			}
			if err != nil || !deleted {
				t.Fatalf("unbind existing binding err=%v deleted=%v", err, deleted)
			}
			var response map[string]any
			if json.Unmarshal(out.Bytes(), &response) != nil || response["id"] != "binding-1" {
				t.Fatalf("wrong unbind output %q", out.String())
			}
		})
	}
}
