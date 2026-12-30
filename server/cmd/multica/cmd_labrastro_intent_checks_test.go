package main

import (
	"fmt"
	"net/http"
	"testing"
)

func TestBaselineIntentCheck(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		if r.Method == "POST" {
			fmt.Fprint(w, `{"phase":"queued"}`)
		} else if r.URL.Query().Has("issue_id") {
			fmt.Fprint(w, `{"items":[]}`)
		} else {
			fmt.Fprint(w, `{"receipt":{"phase":"pending_confirmation"}}`)
		}
	})
	file := writeBaselineInput(t, `{"request_id":"one","schema":"intent.v1"}`)
	run := func(args ...string) map[string]any {
		t.Helper()
		out, stderr, code := executeBaseline(t, append([]string{"intent-check"}, args...)...)
		if code != 0 {
			t.Fatal(out, stderr, code)
		}
		return baselineJSON(t, out)
	}
	if got := run("request", baselineTestProject, "--file", file); got["phase"] != "queued" {
		t.Fatal(got)
	}
	if got := run("get", baselineTestProject, "--check", "id"); got["receipt"].(map[string]any)["phase"] != "pending_confirmation" {
		t.Fatal(got)
	}
	run("list", baselineTestProject, "--issue", "issue", "--output", "json")
	if _, _, code := executeBaseline(t, "intent-check", "confirm", baselineTestProject, "--check", "id", "--file", file); code == 0 {
		t.Fatal("retired confirmation accepted")
	}
	got := calls()
	base := "/api/projects/" + baselineTestProject
	if len(got) != 3 || got[0].Method != "POST" || got[0].Path != base+"/wiki-agent/intent-checks" || got[0].Body["request_id"] != "one" || got[1].Method != "GET" || got[1].Path != base+"/baseline/intent-checks/id" || got[2].Method != "GET" || got[2].Query.Get("issue_id") != "issue" {
		t.Fatal(got)
	}
}
