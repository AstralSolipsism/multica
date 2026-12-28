package main

import (
	"fmt"
	"net/http"
	"testing"
)

func TestBaselineIntentCheck(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		fmt.Fprint(w, `{"phase":"pending_confirmation"}`)
	})
	file := writeBaselineInput(t, `{"action":"deny","input_sha256":"snapshot"}`)
	for _, args := range [][]string{{"request", baselineTestProject, "--file", file}, {"confirm", baselineTestProject, "--check", "id", "--file", file}, {"get", baselineTestProject, "--check", "id"}, {"list", baselineTestProject, "--issue", "issue", "--output", "json"}} {
		out, stderr, code := executeBaseline(t, append([]string{"intent-check"}, args...)...)
		if code != 0 || baselineJSON(t, out)["phase"] != "pending_confirmation" {
			t.Fatal(out, stderr, code)
		}
	}
	got := calls()
	base := "/api/projects/" + baselineTestProject
	if len(got) != 4 || got[0].Path != base+"/wiki-agent/intent-checks" || got[1].Path != base+"/baseline/intent-checks/id/confirm" || got[1].Body["action"] != "deny" || got[2].Method != "GET" || got[3].Method != "GET" {
		t.Fatal(got)
	}
}
