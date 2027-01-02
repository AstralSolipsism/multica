package main

import (
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
)

func TestWikiAgentCommands(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		if input := r.URL.Query().Get("decision_input_id"); input != "" {
			fmt.Fprintf(w, `{"decision_input_id":"%s","binding_epoch":1,"result":"applied"}`, input)
			return
		}
		fmt.Fprint(w, `{"binding_epoch":1,"result":"applied"}`)
	})
	run := func(command string, args ...string) {
		t.Helper()
		cmd := newWikiAgentCmd()
		cmd.SetOut(io.Discard)
		cmd.SetArgs(append([]string{command, baselineTestProject}, args...))
		if err := cmd.Execute(); err != nil {
			t.Fatal(err)
		}
	}
	run("get")
	run("set", "--clear")
	run("ask", "--page", "map", "--component", "ledger", "--to", "4", "--question", "Why?")
	run("proposals", "--file", writeBaselineInput(t, `{"edit_kind":"contract_change"}`))
	run("decide", "--proposal", baselineTestProject, "--decision", "approved_pending")
	run("ask", "--question", "What would change?")
	run("permissions", "--file", writeBaselineInput(t, `{"binding_epoch":1,"base_revision":0,"can_decide":false,"can_execute":true}`))
	run("get", "--permission-revision", "1")
	cmd := newClauseCmd()
	cmd.SetOut(io.Discard)
	cmd.SetArgs([]string{"activate", baselineTestProject, "clause", "--version", "version", "--decision-input", "input", "--output", "json"})
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	run("set", "--decision-input", baselineTestProject, "--binding-epoch", "0", "--agent", baselineTestProject, "--if-unbound", "--checkin-enabled=false")
	run("get", "--decision-input", baselineTestProject)
	run("set", "--binding-epoch", "1", "--base-fact-sync-scope", `[" A,B "]`, "--fact-sync-scope=")
	run("set", "--decision-input", baselineTestIssueID, "--binding-epoch", "1",
		"--base-fact-sync-scope", `[" A,B ","BR-4,BR-5"]`,
		"--fact-sync-scope", " A,B ", "--fact-sync-scope", "BR-4,BR-5", "--fact-sync-scope", "rules#BR-4")
	got := calls()
	if len(got) != 13 || len(got[5].Body) != 1 || got[5].Body["question"] != "What would change?" {
		t.Fatal(got)
	}
	if got[0].Path != "/api/projects/"+baselineTestProject+"/wiki-agent" || got[1].Method != "PATCH" || got[2].Body["component_fqn"] != "ledger" || got[2].Body["to_revision"] != 4.0 || got[3].Body["edit_kind"] != "contract_change" || got[4].Body["decision"] != "approved_pending" {
		t.Fatal(got)
	}
	if got[6].Path != got[0].Path+"/permissions" || got[6].Method != "POST" || got[6].Body["can_decide"] != false || got[7].Query.Get("permission_revision") != "1" || got[8].Body["decision_input_id"] != "input" {
		t.Fatal(got[6:])
	}
	if body := got[9].Body; got[9].Method != "PATCH" || body["decision_input_id"] != baselineTestProject || body["binding_epoch"] != 0.0 || body["if_unbound"] != true || body["checkin_enabled"] != false || got[10].Query.Get("decision_input_id") != baselineTestProject {
		t.Fatal(got[9:])
	}
	if body := got[11].Body; body["base_fact_sync_scope"].([]any)[0] != " A,B " || len(body["fact_sync_scope"].([]any)) != 0 {
		t.Fatal(body)
	}
	if scope := got[12].Body["fact_sync_scope"].([]any); !slices.Equal(scope, []any{" A,B ", "BR-4,BR-5", "rules#BR-4"}) {
		t.Fatal(scope)
	}
	if v, ok := got[1].Body["wiki_agent_id"]; !ok || v != nil {
		t.Fatal(got[1])
	}
}

func TestWikiSettingsRecovery(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		if r.Method == http.MethodPatch {
			w.WriteHeader(503)
			return
		}
		// An older server can ignore the receipt selector and return current settings.
		fmt.Fprint(w, `{"binding_epoch":4,"current_input_id":"new"}`)
	})
	run := func(action string, flags ...string) error {
		cmd := newWikiAgentCmd()
		cmd.SetOut(io.Discard)
		cmd.SetErr(io.Discard)
		cmd.SetArgs(append([]string{action, baselineTestProject, "--decision-input", baselineTestIssueID}, flags...))
		return cmd.Execute()
	}
	if err := run("set", "--clear"); err == nil || len(calls()) != 0 {
		t.Fatal("missing epoch reached server", err, calls())
	}
	for _, flags := range [][]string{
		{"--base-fact-sync-scope", "[]"},
		{"--base-fact-sync-scope", "null", "--fact-sync-scope="},
		{"--base-fact-sync-scope", "[", "--fact-sync-scope="},
	} {
		if err := run("set", append([]string{"--binding-epoch", "3"}, flags...)...); err == nil || !strings.Contains(err.Error(), "--base-fact-sync-scope") || len(calls()) != 0 {
			t.Fatal(flags, err, calls())
		}
	}
	err := run("set", "--clear", "--binding-epoch", "3")
	if err == nil || !strings.Contains(err.Error(), "wiki-agent get "+baselineTestProject+" --decision-input "+baselineTestIssueID) || len(calls()) != 1 {
		t.Fatal("expected the original receipt lookup and no retry", err, calls())
	}
	if err := run("get"); err == nil || !strings.Contains(err.Error(), "receipt") {
		t.Fatal("accepted current settings as a receipt", err)
	}
}
