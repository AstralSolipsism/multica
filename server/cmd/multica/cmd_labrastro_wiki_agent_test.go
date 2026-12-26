package main

import (
	"fmt"
	"io"
	"net/http"
	"testing"
)

func TestWikiAgentCommands(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		fmt.Fprint(w, `{"id":"accepted"}`)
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
	got := calls()
	if len(got) != 5 || got[0].Path != "/api/projects/"+baselineTestProject+"/wiki-agent" || got[1].Method != "PATCH" || got[2].Body["component_fqn"] != "ledger" || got[2].Body["to_revision"] != 4.0 || got[3].Body["edit_kind"] != "contract_change" || got[4].Body["decision"] != "approved_pending" {
		t.Fatal(got)
	}
	if v, ok := got[1].Body["wiki_agent_id"]; !ok || v != nil {
		t.Fatal(got[1])
	}
}
