package main

import (
	"net/http"
	"testing"
)

func TestIntentModelRead(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
		baselineWriteJSON(w, 200, map[string]any{"spec_sha256": "digest"})
	})
	out, stderr, code := executeBaseline(t, "intent-model", baselineTestProject, "--page", "rules", "--revision", "2", "--section", "A & B", "--proposal", baselineTestIssueID)
	got := calls()
	if code != 0 || len(got) != 1 || baselineJSON(t, out)["spec_sha256"] != "digest" {
		t.Fatal(out, stderr, got)
	}
	c := got[0]
	if c.Method != "GET" || c.Path != "/api/projects/"+baselineTestProject+"/baseline/intent-model" || c.Query.Get("section") != "A & B" || c.Query.Get("page") != "rules" || c.Query.Get("revision") != "2" || c.Query.Get("proposal_id") != baselineTestIssueID {
		t.Fatal(c)
	}
}
