package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/cli"
)

func TestIssueVerdictRecordAndRecheck(t *testing.T) {
	t.Chdir(initTempGitRepo(t, "https://example.test/shop.git"))
	const path = "server/cmd/multica/api change.go"
	if err := os.MkdirAll("server/cmd/multica", 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("private change\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := boundaryGit(t.Context(), ".", "add", "-N", path); err != nil {
		t.Fatal(err)
	}
	for _, flag := range []string{"--src-prefix=a/", "--no-prefix"} {
		t.Run(flag, func(t *testing.T) {
			patch, err := boundaryGit(t.Context(), ".", "diff", flag, "--", path)
			if err != nil {
				t.Fatal(err)
			}
			testVerdictPaths(t, patch, path)
		})
	}
	t.Run("unified", func(t *testing.T) {
		testVerdictPaths(t, "--- a/api.go\n+++ b/api.go\n@@ -1 +1 @@\n-old\n+private change\n", "api.go")
	})
}

func testVerdictPaths(t *testing.T, patch, path string) {
	t.Chdir(t.TempDir())
	digest := strings.Repeat("ab", 32)
	if err := os.WriteFile("delta.diff", []byte(patch), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("summary.txt", []byte("Reviewed"), 0600); err != nil {
		t.Fatal(err)
	}
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		if r.URL.Path != "/api/issues/"+baselineTestIssueID+"/verdicts" {
			t.Errorf("unexpected request: %s", r.URL)
		}
		if r.Method == http.MethodPost {
			body = maps.Clone(body)
			body["id"], body["latest"], body["validity"] = baselineTestRevisionID, true, "valid"
			body["actor_type"], body["actor_id"] = "agent", baselineTestProject
			if body["request_recheck"] == true || body["recheck_of"] != nil {
				body["qa_record"] = map[string]any{
					"request_recheck": body["request_recheck"], "recheck_of": body["recheck_of"],
					"decision_member_id": "member", "decision_input_id": body["decision_input_id"], "decision_reason": body["decision_reason"],
				}
			}
			body["evidence_refs"] = json.RawMessage(`[{"kind":"comment","id":"note"},{"kind":"attachment","id":"log","test_passed":true}]`)
			json.NewEncoder(w).Encode(body)
			return
		}
		fmt.Fprintf(w, `{"patches":[{"number":42,"pull_request_id":"%s","head_sha":"head","base_sha":"base"}],"contract_snapshot_sha256":"%s","items":[]}`, baselineTestPageID, digest)
	})
	record := []string{"record", baselineTestIssueID, "--stage", "qa", "--verdict", "approved", "--patch-file", "delta.diff", "--summary-file", "summary.txt"}
	out, err := executeVerdict(append(record, "--pr", "42", "--contract-snapshot-sha256", digest, "--evidence-ref", baselineTestIssueID, "--test-passed-ref", baselineTestRevisionID)...)
	if err != nil || !strings.Contains(out, "approved") || !strings.Contains(out, "attachment log revision=0 unavailable=false test_passed") || strings.Count(out, "test_passed") != 1 {
		t.Fatalf("record: %q %v", out, err)
	}
	body := calls()[1].Body
	if fmt.Sprint(body["evidence_refs"]) != "["+baselineTestIssueID+"]" || fmt.Sprint(body["test_passed_refs"]) != "["+baselineTestRevisionID+"]" {
		t.Fatal(body)
	}
	if body["pull_request_id"] != baselineTestPageID || body["head_sha"] != "head" || body["base_sha"] != "base" || body["contract_snapshot_sha256"] != digest ||
		body["stage_kind"] != "qa" || body["summary"] != "Reviewed" || fmt.Sprint(body["reviewed_paths"]) != "["+path+"]" || strings.Contains(fmt.Sprint(body), "private change") {
		t.Fatal(body)
	}
	for flag, value := range map[string]string{"--head-sha": "old", "--base-sha": "old", "--contract-snapshot-sha256": ""} {
		want := "stale_patch"
		if flag == "--contract-snapshot-sha256" {
			want = "stale_contract"
		}
		before := len(calls())
		if _, err := executeVerdict(append(record, flag, value)...); err == nil || !strings.Contains(err.Error(), want) || len(calls()) != before+1 || calls()[before].Method != "GET" {
			t.Fatalf("stale write: %v %v", err, calls())
		}
	}
	list := []string{"list", baselineTestIssueID, "--since", baselineTestRevisionID, "--head-sha", "head", "--base-sha", "base", "--patch-file", "delta.diff"}
	if _, err := executeVerdict(list...); err != nil {
		t.Fatal(err)
	}
	q := calls()[5].Query
	if q.Get("since") != baselineTestRevisionID || q.Get("changed_path") != path || q.Get("base_sha") != "base" || q.Get("head_sha") != "head" || len(q) != 4 {
		t.Fatal(q)
	}
	if err := os.WriteFile("delta.diff", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := executeVerdict(list...); err != nil {
		t.Fatal(err)
	}
	q = calls()[6].Query
	if q.Get("since") != baselineTestRevisionID || q.Get("base_sha") != "base" || q.Get("head_sha") != "head" || len(q) != 3 {
		t.Fatal(q)
	}
	out, err = executeVerdict("record", baselineTestIssueID, "--stage", "primary_review", "--pr", baselineTestPageID,
		"--verdict", "approved", "--reviewed-path", "api.go", "--test-passed-ref", strings.ToUpper(verdictTestRef), "--output", "json")
	var receipt verdictItem
	if err != nil || json.Unmarshal([]byte(out), &receipt) != nil || receipt.ID != baselineTestRevisionID {
		t.Fatalf("JSON receipt: %q %v", out, err)
	}
	request := []string{"record", baselineTestIssueID, "--stage", "qa", "--verdict", "blocked", "--reviewed-path", "render.go", "--summary-file", "summary.txt", "--request-recheck"}
	if out, err := executeVerdict(request...); err != nil || !strings.Contains(out, "requested QA recheck for render.go") {
		t.Fatal(out, err)
	}
	if out, err := executeVerdict(append(request, "--decision-input", baselineTestRevisionID)...); err != nil || !strings.Contains(out, "member input "+baselineTestRevisionID+" by member") {
		t.Fatal(out, err)
	}
	if out, err := executeVerdict(append(request, "--decision-reason", "Boundary changed")...); err != nil || !strings.Contains(out, "agent decision · Boundary changed") {
		t.Fatal(out, err)
	}
	if out, err := executeVerdict("record", baselineTestIssueID, "--stage", "qa", "--verdict", "approved", "--reviewed-path", "render.go", "--recheck-of", baselineTestPageID); err != nil || !strings.Contains(out, "recheck of "+baselineTestPageID+" for render.go") {
		t.Fatal(out, err)
	}
}

func executeVerdict(args ...string) (string, error) {
	cmd := newIssueVerdictCmd()
	cmd.SilenceUsage = true
	var out bytes.Buffer
	cmd.SetOut(&out)
	cmd.SetErr(io.Discard)
	cmd.SetArgs(args)
	err := cmd.Execute()
	return out.String(), err
}

const verdictTestRef = "a0000000-0000-4000-8000-000000000001"

func TestReviewInvalidInputNeverSubmitted(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		t.Errorf("unexpected %s %s", r.Method, r.URL)
	})
	record := []string{"record", baselineTestIssueID, "--stage", "primary_review", "--verdict", "approved", "--reviewed-path", "api.go"}
	wrongSeparator := strings.ReplaceAll(verdictTestRef, "-", "_")
	for _, flags := range [][]string{
		{"--output", "jsno"}, {"--stage", "review"}, {"--verdict", "pass"}, {"--reviewed-path", "../api.go"},
		{"--head-sha", ""}, {"--pr", ""}, {"--pr", "bad"}, {"--contract-snapshot-sha256", "bad"}, {"--request-recheck"}, {"--recheck-of", baselineTestPageID},
		{"--stage", "qa", "--verdict", "blocked", "--request-recheck"},
		{"--stage", "admission", "--test-passed-ref", baselineTestPageID}, {"--evidence-ref", "broken"},
		{"--test-passed-ref", wrongSeparator}, {"--test-passed-ref", compactUUID(verdictTestRef)},
		{"--test-passed-ref", verdictTestRef, "--evidence-ref", strings.ToUpper(verdictTestRef)},
		{"--pr", wrongSeparator}, {"--pr", compactUUID(baselineTestPageID)}, {"--pr", strings.Repeat("0", 31) + "1"},
		{"--stage", "qa", "--recheck-of", wrongSeparator}, {"--contract-snapshot-sha256", "deadbeef"},
	} {
		if out, err := executeVerdict(append(record, flags...)...); cli.ExitCodeFor(err) == 0 || out != "" {
			t.Errorf("%v: %q %v", flags, out, err)
		}
	}
	if _, err := executeVerdict("list", baselineTestIssueID, "--output", "jsno"); err == nil {
		t.Error("invalid list format accepted")
	}
	if _, err := executeBoundaryCheck("run", "--head-sha", "head", "--output", "jsno"); err == nil {
		t.Error("invalid boundary format accepted")
	}
	if _, _, code := executeBaseline(t, "clause", "activate", baselineTestProject, baselineTestPageID, "--version", baselineTestRevisionID, "--output", "jsno"); code != 2 || len(calls()) != 0 {
		t.Fatalf("exit %d, requests %v", code, calls())
	}
}

func TestVerdictWriteOutcome(t *testing.T) {
	wrongScope := fmt.Sprintf(`{"id":"%s","pull_request_id":"%s","head_sha":"head","base_sha":"base",
		"contract_snapshot_sha256":"","stage_kind":"re_review","verdict":"approved","validity":"valid",
		"latest":true,"reviewed_paths":["other.go"]}`, baselineTestRevisionID, baselineTestPageID)
	for _, tc := range []struct {
		status     int
		body, want string
		exit       int
	}{
		{401, "{}", "verdict_rejected (HTTP 401):", cli.ExitAuth},
		{403, `{"code":"review_source_mismatch"}`, "review_source_mismatch", cli.ExitAuth},
		{409, `{"code":"stale_contract"}`, "stale_contract", cli.ExitGeneric},
		{422, `{"code":"invalid_review_evidence"}`, "invalid_review_evidence", cli.ExitValidation},
		{500, "", "verdict_outcome_unknown", cli.ExitGeneric},
		{0, "", "verdict_outcome_unknown", cli.ExitNetwork},
		{201, "{}", "verdict_outcome_unknown", cli.ExitGeneric},
		{201, "invalid", "verdict_outcome_unknown", cli.ExitGeneric},
		{201, wrongScope, "verdict_outcome_unknown", cli.ExitGeneric},
	} {
		_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
			if r.Method == "GET" {
				fmt.Fprintf(w, `{"patches":[{"pull_request_id":"%s","head_sha":"head","base_sha":"base"}],"contract_snapshot_sha256":"","items":[]}`, baselineTestPageID)
				return
			}
			if tc.status == 0 {
				conn, _, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				conn.Close()
				return
			}
			w.WriteHeader(tc.status)
			fmt.Fprint(w, tc.body)
		})
		args := []string{"record", baselineTestIssueID, "--stage", "re_review", "--verdict", "approved", "--reviewed-path", "api.go", "--output", "json"}
		out, err := executeVerdict(args...)
		msg := cli.UserMessage(err)
		if out != "" || cli.ExitCodeFor(err) != tc.exit || !strings.Contains(msg, tc.want) || len(calls()) != 2 || calls()[1].Method != "POST" {
			t.Fatalf("%d: %q %q, requests %v", tc.status, out, msg, calls())
		}
		if tc.want == "verdict_outcome_unknown" && (!strings.Contains(msg, "issue verdict list "+baselineTestIssueID) || !strings.Contains(msg, "head_sha=head base_sha=base")) ||
			tc.status >= 400 && tc.status < 500 && !strings.Contains(msg, "verdict_rejected") {
			t.Error(msg)
		}
	}
}
