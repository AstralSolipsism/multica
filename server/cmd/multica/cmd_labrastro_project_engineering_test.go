package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

func executeEngineering(t *testing.T, args ...string) (string, string, int) {
	t.Helper()
	root := &cobra.Command{Use: "multica", SilenceErrors: true, SilenceUsage: true}
	root.PersistentFlags().String("profile", "", "")
	root.PersistentFlags().String("server-url", "", "")
	root.PersistentFlags().String("workspace-id", "", "")
	project := &cobra.Command{Use: "project"}
	project.AddCommand(newLabrastroProjectEngineeringCmd())
	root.AddCommand(project)
	var out, stderr bytes.Buffer
	root.SetOut(&out)
	root.SetErr(&stderr)
	root.SetArgs(append([]string{"project", "engineering"}, args...))
	cmd, err := root.ExecuteC()
	if err != nil {
		fmt.Fprintln(&stderr, err)
	}
	return out.String(), stderr.String(), labrastroBaselineExitCode(cmd, err)
}

func TestLabrastroEngineeringCLIGetSet(t *testing.T) {
	for _, path := range [][]string{
		{"project", "engineering", "get"},
		{"project", "engineering", "set"},
		{"project", "engineering", "milestone", "list"},
		{"project", "engineering", "milestone", "set"},
		{"project", "engineering", "milestone", "clear"},
	} {
		cmd, _, err := rootCmd.Find(path)
		if err != nil || cmd.Name() != path[len(path)-1] {
			t.Fatalf("%v not registered", path)
		}
	}
	t.Chdir(t.TempDir())
	stages := []any{map[string]any{"stage": float64(9), "title": "Release:验收", "goal": "Verified"}}
	raw, _ := json.Marshal(stages)
	if err := os.WriteFile("stages.json", raw, 0600); err != nil {
		t.Fatal(err)
	}
	milestonesRaw, _ := json.Marshal([]any{map[string]any{"milestone": float64(9), "title": "Release:验收", "goal": "Verified"}})
	if err := os.WriteFile("milestones.json", milestonesRaw, 0600); err != nil {
		t.Fatal(err)
	}
	config := map[string]any{"enabled": true, "current_stage": 9, "mode_summary": "Iterate", "stages": stages, "future_field": "preserved"}
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		if !strings.HasSuffix(r.URL.Path, "/engineering") {
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(404)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"engineering": config, "issue_milestones": map[string]any{}})
	})
	for _, action := range []string{"get", "set"} {
		args := []string{action, baselineTestProject}
		if action == "set" {
			args = append(args, "--milestones-file", "stages.json", "--current-milestone", "9", "--mode-summary", "")
		}
		out, stderr, code := executeEngineering(t, args...)
		if code != 0 || stderr != "" || !strings.Contains(out, "Current milestone: M9") || !strings.Contains(out, "MILESTONE") || !strings.Contains(out, "M9") || !strings.Contains(out, "Release:验收") || !strings.Contains(out, "Verified") {
			t.Fatalf("%d %s %s", code, out, stderr)
		}
	}
	if got := calls()[0]; got.Method != "GET" || len(got.Query) != 0 {
		t.Fatalf("unexpected get request: %+v", got)
	}
	if got := calls()[1]; got.Method != "PATCH" || !reflect.DeepEqual(got.Body["stages"], stages) || got.Body["mode_summary"] != "" || got.Body["current_stage"] != float64(9) {
		t.Fatalf("patch=%+v", got)
	}
	out, stderr, code := executeEngineering(t, "set", baselineTestProject, "--milestones-file", "milestones.json", "--current-milestone", "9")
	if code != 0 || stderr != "" || !strings.Contains(out, "Current milestone: M9") {
		t.Fatalf("milestone flags=%d %s %s", code, out, stderr)
	}
	if got := calls()[2]; got.Method != "PATCH" || !reflect.DeepEqual(got.Body["stages"], stages) || got.Body["current_stage"] != float64(9) {
		t.Fatalf("milestone patch=%+v", got)
	}
	out, stderr, code = executeEngineering(t, "get", baselineTestProject, "--output", "json")
	if code != 0 || stderr != "" || baselineJSON(t, out)["future_field"] != "preserved" || baselineJSON(t, out)["engineering"] != nil {
		t.Fatalf("json=%d %s %s", code, out, stderr)
	}
	_, _, code = executeEngineering(t, "set", baselineTestProject, "--clear-milestones")
	if code != 0 || !reflect.DeepEqual(calls()[4].Body, map[string]any{"stages": []any{}}) {
		t.Fatalf("clear=%+v", calls())
	}
}

func TestLabrastroEngineeringCLIMilestoneSubcommands(t *testing.T) {
	const issueUUIDA = "11111111-1111-4111-8111-111111111111"
	const issueUUIDB = "22222222-2222-4222-8222-222222222222"
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		switch {
		case r.Method == "GET" && r.URL.Path == "/api/issues/OL-1683":
			json.NewEncoder(w).Encode(map[string]any{"id": issueUUIDB, "identifier": "OL-1683"})
		case r.Method == "GET" && strings.HasSuffix(r.URL.Path, "/engineering/issue-milestones"):
			json.NewEncoder(w).Encode(map[string]any{"items": []map[string]any{
				{"issue_id": issueUUIDA, "identifier": "OL-10", "title": "Core API", "status": "in_progress", "milestone": 1},
			}})
		case r.Method == "PATCH" && strings.HasSuffix(r.URL.Path, "/engineering/issue-milestones"):
			ids := body["issue_ids"].([]any)
			json.NewEncoder(w).Encode(map[string]any{"issue_ids": ids, "milestone": body["milestone"], "updated": len(ids)})
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			w.WriteHeader(404)
		}
	})

	out, stderr, code := executeEngineering(t, "milestone", "list", baselineTestProject, "--milestone", "1", "--issue", "OL-1683")
	if code != 0 || stderr != "" || !strings.Contains(out, "MILESTONE") || !strings.Contains(out, "M1") || !strings.Contains(out, "OL-10") || !strings.Contains(out, "Core API") {
		t.Fatalf("list=%d %s %s", code, out, stderr)
	}
	if got := calls()[1]; got.Query.Get("milestone") != "1" || got.Query.Get("issue_id") != issueUUIDB {
		t.Fatalf("list query=%+v", got)
	}

	out, stderr, code = executeEngineering(t, "milestone", "list", baselineTestProject, "--output", "json")
	if code != 0 || stderr != "" || baselineJSON(t, out)["items"] == nil {
		t.Fatalf("list json=%d %s %s", code, out, stderr)
	}

	// issueUUIDB is what the OL-1683 lookup returns: the repeated key skips its lookup, the repeated ID stays out of the PATCH.
	out, stderr, code = executeEngineering(t, "milestone", "set", baselineTestProject, "--milestone", "2", "--issue", issueUUIDA, "--issue", "OL-1683", "--issue", "OL-1683", "--issue", issueUUIDB)
	if code != 0 || stderr != "" || strings.TrimSpace(out) != "Bound 2 issue(s) to M2" {
		t.Fatalf("set=%d %q %q", code, out, stderr)
	}
	if got := calls()[4]; got.Method != "PATCH" || got.Body["milestone"] != float64(2) || !reflect.DeepEqual(got.Body["issue_ids"], []any{issueUUIDA, issueUUIDB}) {
		t.Fatalf("set call=%+v", got)
	}

	out, stderr, code = executeEngineering(t, "milestone", "clear", baselineTestProject, "--issue", issueUUIDA)
	if code != 0 || stderr != "" || strings.TrimSpace(out) != "Cleared milestone for 1 issue(s)" {
		t.Fatalf("clear=%d %q %q", code, out, stderr)
	}
	if got := calls()[5]; got.Method != "PATCH" || got.Body["milestone"] != nil || !reflect.DeepEqual(got.Body["issue_ids"], []any{issueUUIDA}) {
		t.Fatalf("clear call=%+v", got)
	}

	out, stderr, code = executeEngineering(t, "milestone", "clear", baselineTestProject, "--issue", issueUUIDA, "--output", "json")
	if code != 0 || stderr != "" || baselineJSON(t, out)["milestone"] != nil || baselineJSON(t, out)["updated"] != float64(1) {
		t.Fatalf("clear json=%d %s %s", code, out, stderr)
	}
}

func TestLabrastroEngineeringCLIMilestoneErrors(t *testing.T) {
	const issueUUID = "11111111-1111-4111-8111-111111111111"
	for _, args := range [][]string{
		{"milestone", "list"},
		{"milestone", "list", baselineTestProject, "--milestone", "0"},
		{"milestone", "set", baselineTestProject, "--issue", issueUUID},
		{"milestone", "set", baselineTestProject, "--milestone", "0", "--issue", issueUUID},
		{"milestone", "set", baselineTestProject, "--milestone", "1"},
		{"milestone", "clear", baselineTestProject},
	} {
		out, stderr, code := executeEngineering(t, args...)
		if code != 2 || out != "" || stderr == "" {
			t.Fatalf("%v: %d %s %s", args, code, out, stderr)
		}
	}

	// 422 maps to exit code 2; 403 on milestone endpoint does not emit decider-only copy.
	status := 422
	errCode := "engineering_issue_project_mismatch"
	_, _ = serveBaseline(t, func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(map[string]any{"code": errCode, "error": "denied"})
	})
	_, stderr, code := executeEngineering(t, "milestone", "set", baselineTestProject, "--milestone", "1", "--issue", issueUUID)
	if code != 2 || !strings.Contains(stderr, "engineering_issue_project_mismatch") {
		t.Fatalf("422=%d %s", code, stderr)
	}
	status, errCode = 403, "baseline_credential_denied"
	_, stderr, code = executeEngineering(t, "milestone", "set", baselineTestProject, "--milestone", "1", "--issue", issueUUID)
	if code != 1 || strings.Contains(stderr, "only human deciders") || !strings.Contains(stderr, "baseline_credential_denied") {
		t.Fatalf("403=%d %s", code, stderr)
	}
	_, stderr, code = executeEngineering(t, "set", baselineTestProject, "--mode-summary", "Pilot")
	if code != 1 || !strings.Contains(stderr, "baseline_credential_denied") {
		t.Fatalf("config credential refusal=%d %s", code, stderr)
	}

	status, errCode = 500, "internal_error"
	_, stderr, code = executeEngineering(t, "set", baselineTestProject, "--mode-summary", "Pilot")
	if code != 1 || !strings.Contains(stderr, "write outcome unknown") || !strings.Contains(stderr, "project engineering get "+baselineTestProject) {
		t.Fatalf("config write=%d %s", code, stderr)
	}
	_, stderr, code = executeEngineering(t, "get", baselineTestProject)
	if code != 1 || !strings.Contains(stderr, "read failed") {
		t.Fatalf("config read=%d %s", code, stderr)
	}

	// Issue key lookup preserves HTTP exit codes (403/500 -> 1, 404 -> 2) and never prints raw response bodies.
	var lookupStatus int
	var lookupBody string
	_, lookupCalls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		if r.URL.Path != "/api/issues/OL-1683" {
			t.Errorf("unexpected lookup path %s", r.URL.Path)
			w.WriteHeader(404)
			return
		}
		w.WriteHeader(lookupStatus)
		_, _ = w.Write([]byte(lookupBody))
	})
	for _, tc := range []struct {
		name     string
		args     []string
		status   int
		body     string
		wantCode int
	}{
		{"list-403", []string{"milestone", "list", baselineTestProject, "--issue", "OL-1683"}, 403, `{"code":"forbidden","error":"SECRET_RAW_BODY"}`, 1},
		{"list-500", []string{"milestone", "list", baselineTestProject, "--issue", "OL-1683"}, 500, "SECRET_RAW_BODY", 1},
		{"list-404", []string{"milestone", "list", baselineTestProject, "--issue", "OL-1683"}, 404, `{"code":"not_found","error":"SECRET_RAW_BODY"}`, 2},
		{"set-403", []string{"milestone", "set", baselineTestProject, "--milestone", "1", "--issue", "OL-1683"}, 403, `{"error":"SECRET_RAW_BODY"}`, 1},
		{"clear-500", []string{"milestone", "clear", baselineTestProject, "--issue", "OL-1683"}, 500, "SECRET_RAW_BODY", 1},
	} {
		lookupStatus, lookupBody = tc.status, tc.body
		out, stderr, code := executeEngineering(t, tc.args...)
		if code != tc.wantCode || out != "" || strings.Contains(stderr, "SECRET_RAW_BODY") {
			t.Fatalf("%s: code=%d want=%d out=%q stderr=%q", tc.name, code, tc.wantCode, out, stderr)
		}
	}
	beforeInvalid := len(lookupCalls())
	for _, badRef := range []string{"not-an-issue", "1234abcd"} {
		out, stderr, code := executeEngineering(t, "milestone", "list", baselineTestProject, "--issue", badRef)
		if code != 2 || out != "" || stderr == "" {
			t.Fatalf("badRef=%q: code=%d out=%q stderr=%q", badRef, code, out, stderr)
		}
	}
	if len(lookupCalls()) != beforeInvalid {
		t.Fatalf("invalid issue refs should not issue HTTP requests: %+v", lookupCalls()[beforeInvalid:])
	}
}

func TestLabrastroEngineeringCLIArgumentsAndFiles(t *testing.T) {
	outside := t.TempDir()
	inside := t.TempDir()
	t.Chdir(inside)
	if err := os.WriteFile(filepath.Join(outside, "outside.json"), []byte("[]"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "outside.json"), "escape.json"); err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct{ name, content string }{
		{"null.json", "null"}, {"object.json", "{}"}, {"invalid.json", "["},
		{"invalid-utf8.json", string([]byte{0xff})}, {"large.json", strings.Repeat(" ", 1<<20) + "[]"},
		{"both-keys.json", `[{"milestone":1,"stage":1,"title":"Dup"}]`},
	} {
		if err := os.WriteFile(tt.name, []byte(tt.content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	cases := [][]string{
		{"get"}, {"set", baselineTestProject}, {"set", baselineTestProject, "--current-milestone", "0"},
		{"set", baselineTestProject, "--current-milestone", "1.5"}, {"get", baselineTestProject, "--output", "yaml"},
		{"set", baselineTestProject, "--clear-milestones=false"},
		{"set", baselineTestProject, "--mainline-issue", "OL-1"},
	}
	for _, file := range []string{filepath.Join(outside, "outside.json"), "escape.json", "null.json", "object.json", "invalid.json", "invalid-utf8.json", "large.json", "missing.json", "both-keys.json"} {
		cases = append(cases, []string{"set", baselineTestProject, "--milestones-file", file})
	}
	for _, args := range cases {
		out, stderr, code := executeEngineering(t, args...)
		if code != 2 || out != "" || stderr == "" {
			t.Fatalf("%v: %d %s %s", args, code, out, stderr)
		}
	}
}

func TestLabrastroEngineeringCLIMilestoneFlagsMutuallyExclusive(t *testing.T) {
	t.Chdir(t.TempDir())
	if err := os.WriteFile("ok.json", []byte("[]"), 0600); err != nil {
		t.Fatal(err)
	}
	_, calls := serveBaseline(t, func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
		json.NewEncoder(w).Encode(map[string]any{"engineering": map[string]any{
			"enabled": true, "current_stage": 1, "mode_summary": "", "stages": []any{},
		}})
	})
	out, stderr, code := executeEngineering(t, "set", baselineTestProject, "--milestones-file", "ok.json", "--clear-milestones")
	if code != 2 || out != "" || !strings.Contains(stderr, "mutually exclusive") {
		t.Errorf("expected mutually exclusive argument error: code=%d stdout=%q stderr=%q", code, out, stderr)
	}
	if got := calls(); len(got) != 0 {
		t.Errorf("mutually exclusive flags must not send requests: %+v", got)
	}
}

func TestLabrastroEngineeringCLIMilestoneIssueLimit(t *testing.T) {
	// Every request answers with one object; issue lookups get a valid UUID derived from the key.
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		json.NewEncoder(w).Encode(map[string]any{"id": fmt.Sprintf("11111111-1111-4111-8111-%012s", strings.TrimPrefix(strings.ToLower(r.URL.Path), "/api/issues/ol-")), "identifier": "OL-1"})
	})
	keys := func(count int) (refs []string) {
		for i := range count {
			refs = append(refs, fmt.Sprintf("OL-%d", 1001+i))
		}
		return
	}
	// check expects the exit code, the request count and the issue IDs of the final
	// request: exit 2 stops at 100 lookups, exit 0 adds one PATCH of 100 IDs.
	check := func(name string, exit, reqs, ids int, refs ...string) {
		args := []string{"milestone", "set", baselineTestProject, "--milestone", "1", "--output", "json"}
		for _, ref := range refs {
			args = append(args, "--issue", ref)
		}
		before := len(calls())
		out, stderr, code := executeEngineering(t, args...)
		patched, _ := calls()[len(calls())-1].Body["issue_ids"].([]any)
		if code != exit || len(calls())-before != reqs || len(patched) != ids || (exit == 2 && (out != "" || !strings.Contains(stderr, "at most 100 unique --issue values are allowed"))) {
			t.Fatalf("%s: code=%d out=%q stderr=%q calls=%d ids=%d", name, code, out, stderr, len(calls())-before, len(patched))
		}
	}
	const firstUUID = "11111111-1111-4111-8111-000000001001" // what the OL-1001 lookup returns
	check("100 distinct", 0, 101, 100, keys(100)...)
	check("101 distinct", 2, 100, 0, keys(101)...)
	check("case variant repeat", 2, 100, 0, append([]string{"ol-1001"}, keys(101)...)...)
	check("known UUID at the cap", 0, 101, 100, append(keys(100), firstUUID)...)
}

func TestLabrastroEngineeringCLIHumanRequired(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		w.WriteHeader(403)
		json.NewEncoder(w).Encode(map[string]any{"error": "SECRET_RESPONSE"})
	})
	out, stderr, code := executeEngineering(t, "set", baselineTestProject, "--current-milestone", "9", "--output", "json")
	if code != 1 || out != "" || !strings.Contains(stderr, "only human deciders can change the current milestone") || !strings.Contains(stderr, "task agents and human deciders can update the approach and replace or clear milestones") || strings.Contains(stderr, "SECRET_RESPONSE") || len(calls()) != 1 {
		t.Fatalf("refusal=%d %s %s %+v", code, out, stderr, calls())
	}
	out, stderr, code = executeEngineering(t, "release-policy", "get", baselineTestProject, "--output", "json")
	if code != 1 || out != "" || !strings.Contains(stderr, "HTTP 403") || strings.Contains(stderr, "milestone") || strings.Contains(stderr, "SECRET_RESPONSE") {
		t.Fatalf("policy read=%d %s %s", code, out, stderr)
	}
}

func TestLabrastroEngineeringCLISetHelpOmitsUnusedCurrentMilestoneDefault(t *testing.T) {
	out, stderr, code := executeEngineering(t, "set", "--help")
	if code != 0 || stderr != "" {
		t.Fatalf("help=%d %s %s", code, out, stderr)
	}
	// --current-milestone is sent only when passed: its default is never used,
	// so the help must not advertise one.
	line := ""
	for _, candidate := range strings.Split(out, "\n") {
		if strings.Contains(candidate, "--current-milestone") {
			line = candidate
		}
	}
	if !strings.Contains(line, "--current-milestone int32") || !strings.Contains(line, "Current milestone (positive integer)") || strings.Contains(line, "default") {
		t.Fatalf("--current-milestone help line: %q", line)
	}
}
