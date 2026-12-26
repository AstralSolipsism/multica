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
	t.Chdir(t.TempDir())
	if err := os.WriteFile("delta.diff", []byte("--- a/api.go\n+++ b/api.go\n@@ -1 +1 @@\n-old\n+private change\n"), 0600); err != nil {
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
			fmt.Fprint(w, `{"id":"recorded","validity":"valid","verdict":"approved","latest":true}`)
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
	out, err := run(append(record, "--pr", "42")...)
	if err != nil || !strings.Contains(out, "approved") {
		t.Fatalf("record: %q %v", out, err)
	}
	body := calls()[1].Body
	if body["pull_request_id"] != baselineTestPageID || body["head_sha"] != "head" || body["base_sha"] != "base" || body["contract_snapshot_sha256"] != "digest" ||
		body["stage_kind"] != "qa" || body["summary"] != "Reviewed" || fmt.Sprint(body["reviewed_paths"]) != "[api.go]" || strings.Contains(fmt.Sprint(body), "private change") {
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
	if q.Get("since") != baselineTestRevisionID || q.Get("changed_path") != "api.go" || q.Get("base_sha") != "base" || q.Get("head_sha") != "head" || len(q) != 4 {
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
}
