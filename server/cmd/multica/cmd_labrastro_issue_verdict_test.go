package main

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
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
			if body["request_recheck"] == true {
				if body["decision_input_id"] == baselineTestRevisionID {
					fmt.Fprintf(w, `{"qa_record":{"request_recheck":true,"decision_member_id":"member","decision_input_id":"%s"}}`, baselineTestRevisionID)
					return
				}
				if body["decision_reason"] == "Boundary changed" {
					fmt.Fprint(w, `{"qa_record":{"request_recheck":true,"decision_reason":"Boundary changed"}}`)
					return
				}
				fmt.Fprint(w, `{"id":"request","qa_record":{"request_recheck":true},"reviewed_paths":["render.go"]}`)
				return
			}
			if body["recheck_of"] == baselineTestPageID {
				fmt.Fprintf(w, `{"qa_record":{"recheck_of":"%s"},"reviewed_paths":["render.go"]}`, baselineTestPageID)
				return
			}
			fmt.Fprint(w, `{"id":"recorded","validity":"valid","verdict":"approved","latest":true,
				"evidence_refs":[{"kind":"comment","id":"note"},{"kind":"attachment","id":"log","test_passed":true}]}`)
			return
		}
		fmt.Fprintf(w, `{"patches":[{"number":42,"pull_request_id":"%s","head_sha":"head","base_sha":"base"}],"contract_snapshot_sha256":"digest","items":[]}`, baselineTestPageID)
	})
	run := func(args ...string) (string, error) {
		cmd := newIssueVerdictCmd()
		var out bytes.Buffer
		cmd.SetOut(&out)
		cmd.SetErr(io.Discard)
		cmd.SetArgs(args)
		err := cmd.Execute()
		return out.String(), err
	}
	record := []string{"record", baselineTestIssueID, "--stage", "qa", "--verdict", "approved", "--patch-file", "delta.diff", "--summary-file", "summary.txt"}
	out, err := run(append(record, "--pr", "42", "--evidence-ref", baselineTestIssueID, "--test-passed-ref", baselineTestRevisionID)...)
	if err != nil || !strings.Contains(out, "approved") || !strings.Contains(out, "attachment log revision=0 unavailable=false test_passed") || strings.Count(out, "test_passed") != 1 {
		t.Fatalf("record: %q %v", out, err)
	}
	body := calls()[1].Body
	if fmt.Sprint(body["evidence_refs"]) != "["+baselineTestIssueID+"]" || fmt.Sprint(body["test_passed_refs"]) != "["+baselineTestRevisionID+"]" {
		t.Fatal(body)
	}
	if body["pull_request_id"] != baselineTestPageID || body["head_sha"] != "head" || body["base_sha"] != "base" || body["contract_snapshot_sha256"] != "digest" ||
		body["stage_kind"] != "qa" || body["summary"] != "Reviewed" || fmt.Sprint(body["reviewed_paths"]) != "["+path+"]" || strings.Contains(fmt.Sprint(body), "private change") {
		t.Fatal(body)
	}
	if _, err := run(append(record, "--head-sha", "old")...); err == nil || !strings.Contains(err.Error(), "stale_patch") || len(calls()) != 3 {
		t.Fatalf("stale write: %v %v", err, calls())
	}
	list := []string{"list", baselineTestIssueID, "--since", baselineTestRevisionID, "--head-sha", "head", "--base-sha", "base", "--patch-file", "delta.diff"}
	if _, err := run(list...); err != nil {
		t.Fatal(err)
	}
	q := calls()[3].Query
	if q.Get("since") != baselineTestRevisionID || q.Get("changed_path") != path || q.Get("base_sha") != "base" || q.Get("head_sha") != "head" || len(q) != 4 {
		t.Fatal(q)
	}
	if err := os.WriteFile("delta.diff", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := run(list...); err != nil {
		t.Fatal(err)
	}
	q = calls()[4].Query
	if q.Get("since") != baselineTestRevisionID || q.Get("base_sha") != "base" || q.Get("head_sha") != "head" || len(q) != 3 {
		t.Fatal(q)
	}
	request := []string{"record", baselineTestIssueID, "--stage", "qa", "--verdict", "blocked", "--reviewed-path", "render.go", "--summary-file", "summary.txt", "--request-recheck"}
	if out, err := run(request...); err != nil || !strings.Contains(out, "requested QA recheck for render.go") {
		t.Fatal(out, err)
	}
	if out, err := run(append(request, "--decision-input", baselineTestRevisionID)...); err != nil || !strings.Contains(out, "member input "+baselineTestRevisionID+" by member") {
		t.Fatal(out, err)
	}
	if out, err := run(append(request, "--decision-reason", "Boundary changed")...); err != nil || !strings.Contains(out, "agent decision · Boundary changed") {
		t.Fatal(out, err)
	}
	if out, err := run("record", baselineTestIssueID, "--stage", "qa", "--verdict", "approved", "--reviewed-path", "render.go", "--recheck-of", baselineTestPageID); err != nil || !strings.Contains(out, "recheck of "+baselineTestPageID+" for render.go") {
		t.Fatal(out, err)
	}
}
