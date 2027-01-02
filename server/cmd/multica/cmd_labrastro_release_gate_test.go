package main

import (
	"bytes"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

func TestReleaseProxyPreflight(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell gh fixture")
	}
	dir := t.TempDir()
	gh := filepath.Join(dir, "gh")
	if err := os.WriteFile(gh, []byte(`#!/bin/sh
echo '{"number":7,"url":"https://github.com/acme/ui/pull/7","state":"'"$(cat state)"'","headRefOid":"abc","baseRefOid":"def"}'
`), 0700); err != nil {
		t.Fatal(err)
	}
	setState := func(state string) {
		if err := os.WriteFile(filepath.Join(dir, "state"), []byte(state), 0600); err != nil {
			t.Fatal(err)
		}
	}
	setState("OPEN")
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		if r.URL.Path != "/api/issues/pull-requests/release-check" || body["url"] != "https://github.com/acme/ui/pull/7" || body["head_sha"] != "abc" || body["base_sha"] != "def" {
			t.Error(r.URL, body)
		}
		if body["attempts"] != nil {
			w.WriteHeader(204)
			return
		}
		fmt.Fprint(w, `{"allowed":true,"attempts":["receipt"],"missing_items":[{"code":"tests_missing","detail":"No passing test","recovery_action":"Run tests"}]}`)
	})
	var stderr bytes.Buffer
	cmd := &cobra.Command{Use: "proxy"}
	cmd.SetContext(t.Context())
	cmd.SetErr(&stderr)
	args := []string{"pr", "merge", "-R", "acme/ui", "--squash", "--", "7"}
	info := classifyGHInvocation(args, "", dir)
	out, confirm, err := preflightGHMerge(cmd, gh, os.Environ(), dir, &info, args)
	if err != nil || confirm == nil || !slices.Equal(out[5:], []string{"--match-head-commit=abc", "--", "7"}) || !strings.Contains(stderr.String(), "Run tests") {
		t.Fatal(err, out, stderr.String())
	}
	confirm()
	if len(calls()) != 1 {
		t.Fatal("a queued merge must not be confirmed")
	}
	setState("MERGED")
	confirm()
	if len(calls()) != 2 || calls()[1].Body["attempts"] == nil {
		t.Fatal(calls())
	}
	info = classifyGHInvocation([]string{"pr", "merge", "7", "--match-head-commit", "other"}, "", dir)
	if _, _, err := preflightGHMerge(cmd, gh, os.Environ(), dir, &info, args); err == nil || len(calls()) != 2 {
		t.Fatal("stale head was accepted")
	}
}

func TestReleaseProxyBlocked(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell gh fixture")
	}
	dir := t.TempDir()
	gh := filepath.Join(dir, "gh")
	if err := os.WriteFile(gh, []byte(`#!/bin/sh
echo '{"number":7,"url":"https://github.com/acme/ui/pull/7","state":"OPEN","headRefOid":"abc","baseRefOid":"def"}'
`), 0700); err != nil {
		t.Fatal(err)
	}
	serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		w.WriteHeader(409)
		fmt.Fprint(w, `{"code":"release_gate_blocked","missing_items":[{"code":"open_question","recovery_action":"Answer question"}]}`)
	})
	cmd := &cobra.Command{Use: "proxy"}
	var stderr bytes.Buffer
	cmd.SetContext(t.Context())
	cmd.SetErr(&stderr)
	args := []string{"pr", "merge", "7", "--admin"}
	info := classifyGHInvocation(args, "", dir)
	if out, confirm, err := preflightGHMerge(cmd, gh, os.Environ(), dir, &info, args); err == nil || confirm != nil || out != nil || !strings.Contains(stderr.String(), "Answer question") {
		t.Fatal(err, stderr.String())
	}
}

func TestReleaseCheckCLI(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		switch r.URL.Path {
		case "/api/issues/" + baselineTestIssueID + "/verdicts":
			fmt.Fprintf(w, `{"patches":[{"number":12,"pull_request_id":"%s","head_sha":"head","base_sha":"base"}]}`, baselineTestPageID)
		case "/api/issues/" + baselineTestIssueID + "/release-check":
			if r.URL.Query().Get("history") == "true" {
				fmt.Fprint(w, `[{"operation":"done","patches":[{"number":12,"base_sha":"base","head_sha":"head","test_evidence":[{"source":"ci","accepted":true,"test":"orders.go::TestWindow","name":"linux","execution":{"case_id":"orders::TestWindow","attempt":2}},{"source":"ci","accepted":false,"required_job":"mac"}]}]}]`)
				return
			}
			w.WriteHeader(409)
			fmt.Fprint(w, `{"code":"release_gate_blocked","allowed":false,"revision":9007199254740993,"missing_items":[{"code":"qa_missing","recovery_action":"Ask QA"}]}`)
		case "/api/projects/" + baselineTestProject + "/engineering/release-policy":
			fmt.Fprint(w, `{"release_gate_mode":"enforce","require_tests":false}`)
		default:
			t.Error(r.URL)
		}
	})
	var out bytes.Buffer
	cmd := newReleaseCheckCmd()
	cmd.SetOut(&out)
	cmd.SetErr(&out)
	cmd.SilenceUsage = true
	cmd.SilenceErrors = true
	cmd.SetArgs([]string{baselineTestIssueID, "--pr", "12", "--output", "json"})
	if err := cmd.Execute(); err == nil || !strings.Contains(out.String(), "Ask QA") || !strings.Contains(out.String(), "9007199254740993") {
		t.Fatal(out.String(), err)
	}
	if b := calls()[1].Body; b["expected_base_sha"] != "base" || b["expected_head_sha"] != "head" || b["pull_request_id"] != baselineTestPageID {
		t.Fatal(b)
	}
	cmd = newReleasePolicyCmd()
	cmd.SetOut(&out)
	cmd.SetArgs([]string{"set", baselineTestProject, "--mode", "enforce", "--require-tests=false"})
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	if b := calls()[2].Body; len(b) != 2 || b["release_gate_mode"] != "enforce" || b["require_tests"] != false {
		t.Fatal(b)
	}
	out.Reset()
	cmd = newReleaseCheckCmd()
	cmd.SetOut(&out)
	cmd.SetArgs([]string{baselineTestIssueID, "--history"})
	if err := cmd.Execute(); err != nil || !strings.Contains(out.String(), "PR #12 base..head") ||
		!strings.Contains(out.String(), "ci accepted=true test=orders.go::TestWindow name=linux") ||
		!strings.Contains(out.String(), "ci accepted=false required_job=mac") || !strings.Contains(out.String(), `"case_id":"orders::TestWindow"`) {
		t.Fatal(out.String(), err)
	}
}

func TestReleaseCheckPreview(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		if r.Method != http.MethodGet {
			t.Error("preview wrote", r.Method, r.URL)
		}
		switch r.URL.Path {
		case "/api/issues/" + baselineTestIssueID + "/verdicts":
			fmt.Fprintf(w, `{"patches":[{"number":12,"pull_request_id":"%s","head_sha":"head","base_sha":"base"},{"number":13,"pull_request_id":"%s","head_sha":"head"}]}`, baselineTestPageID, baselineTestRevisionID)
		case "/api/issues/" + baselineTestIssueID + "/release-check":
			if r.URL.Query().Get("target_status") == "qa" {
				fmt.Fprint(w, `{"allowed":true,"release_gate_mode":"observe"}`)
				return
			}
			w.WriteHeader(409)
			fmt.Fprint(w, `{"code":"release_gate_blocked","allowed":false,"missing_items":[{"code":"qa_missing"}]}`)
		default:
			t.Error(r.URL)
		}
	})
	run := func(args ...string) (string, error) {
		var out bytes.Buffer
		cmd := newReleaseCheckCmd()
		cmd.SilenceErrors, cmd.SilenceUsage = true, true
		cmd.SetOut(&out)
		cmd.SetArgs(append([]string{baselineTestIssueID, "--preview", "--output", "json"}, args...))
		err := cmd.Execute()
		return out.String(), err
	}
	if _, err := run("--history"); err == nil || len(calls()) != 0 {
		t.Fatal("preview accepted history", err, calls())
	}
	if out, err := run("--target-status", "qa"); err != nil || baselineJSON(t, out)["allowed"] != true {
		t.Fatal(out, err)
	}
	if out, err := run("--pr", "12"); err == nil || baselineJSON(t, out)["allowed"] != false || !strings.Contains(out, "qa_missing") {
		t.Fatal(out, err)
	}
	got := calls()
	if len(got) != 3 || len(got[0].Query) != 1 || got[0].Query.Get("target_status") != "qa" {
		t.Fatal(got)
	}
	q := got[2].Query
	if len(q) != 3 || q.Get("pull_request_id") != baselineTestPageID || q.Get("expected_head_sha") != "head" || q.Get("expected_base_sha") != "base" {
		t.Fatal(q)
	}
	if _, err := run("--pr", "13"); err == nil || len(calls()) != 4 || calls()[3].Path != "/api/issues/"+baselineTestIssueID+"/verdicts" {
		t.Fatal("previewed an incomplete comparison", err, calls())
	}
}

func TestReleaseCheckUnknownOutcome(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		fmt.Fprint(w, `{}`)
	})
	cmd := newReleaseCheckCmd()
	cmd.SilenceUsage, cmd.SilenceErrors = true, true
	cmd.SetArgs([]string{baselineTestIssueID})
	if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), "--history") || len(calls()) != 1 || calls()[0].Method != "POST" {
		t.Fatal(err, calls())
	}
}
