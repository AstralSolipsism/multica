package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/spf13/cobra"
)

const (
	rateQuotaSnapshot = `{"plan_type":"plus","status":"allowed","observed_at":"2026-12-20T15:00:00Z","windows":[{"kind":"session","used_percent":62.5,"window_minutes":300,"resets_at":"2026-12-20T18:30:00Z"},{"kind":"weekly","used_percent":81}]}`

	// One runtime per merge case against rate_limits observed at
	// 2026-12-20T15:00:00Z (unix 1797778800).
	runtimeQuotaRuntimes = `[
		{"id":"rt-rate","name":"Codex","provider":"codex","plan_quota":{"status":"ok","observed_at":1797775200,"windows":[{"name":"session","used_percent":10}]}},
		{"id":"rt-plan","name":"Antigravity","provider":"antigravity","plan_quota":{"status":"limited","observed_at":1797782400,"windows":[{"group":"gemini","name":"5h","used_percent":100,"resets_at":1797786000}]}},
		{"id":"rt-tie","name":"Tie","provider":"codex","plan_quota":{"status":"ok","observed_at":1797778800,"windows":[{"name":"session"}]}},
		{"id":"rt-pools","name":"OMP","provider":"omp","plan_quota":{"status":"ok","observed_at":1797778800,"account_pools":[{"id":"anthropic","status":"ok","accounts":[{"label":"19*","status":"ok","windows":[{"name":"5h","used_percent":35,"resets_at":1797789600}]},{"label":"ca*9*","status":"exhausted","windows":[{"name":"weekly","used_percent":100}]}]}]}},
		{"id":"rt-empty","name":"Empty","provider":"claude","plan_quota":{"status":"ok","observed_at":1797775200,"windows":[{"name":"weekly_opus","used_percent":40}]}},
		{"id":"rt-unreadable","name":"Unreadable","provider":"claude","plan_quota":{"status":"ok","observed_at":1797775200,"windows":[{"name":"weekly_sonnet","used_percent":5}]}},
		{"id":"rt-bare","name":"Bare","provider":"omp","plan_quota":{"status":"ok","observed_at":1797778800,"windows":[]}},
		{"id":"rt-none","name":"None","provider":"qoder_cloud"}
	]`
	runtimeQuotaRateLimits = `{"rate_limits":{
		"rt-rate":` + rateQuotaSnapshot + `,
		"rt-plan":{"windows":[{"kind":"session","label":"Gemini · 5h","used_percent":100,"resets_at":"2026-12-20T17:00:00Z","status":"rejected"}],"observed_at":"2026-12-20T15:00:00Z"},
		"rt-tie":{"windows":[{"kind":"weekly","used_percent":30}],"observed_at":"2026-12-20T15:00:00Z"},
		"rt-empty":{"windows":[],"observed_at":"2026-12-20T15:00:00Z"},
		"rt-unreadable":{"windows":[{"kind":"session"}],"observed_at":"yesterday"}
	}}`
)

// runtimeQuotaStub serves the runtime list, the workspace rate limits and the
// rate limits of rt-rate, rt-none and a missing runtime. It fails the test on
// any other request and reports which rate-limit endpoint was read.
func runtimeQuotaStub(t *testing.T) (srv *httptest.Server, workspaceRead, ownRead *atomic.Bool) {
	t.Helper()
	workspaceRead, ownRead = &atomic.Bool{}, &atomic.Bool{}
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/runtimes":
			_, _ = io.WriteString(w, runtimeQuotaRuntimes)
		case "/api/runtimes/rate-limits":
			workspaceRead.Store(true)
			_, _ = io.WriteString(w, runtimeQuotaRateLimits)
		case "/api/runtimes/rt-rate/rate-limits":
			ownRead.Store(true)
			_, _ = io.WriteString(w, `{"rate_limits":`+rateQuotaSnapshot+`}`)
		case "/api/runtimes/rt-none/rate-limits":
			ownRead.Store(true)
			_, _ = io.WriteString(w, `{"rate_limits":null}`)
		case "/api/runtimes/rt-missing/rate-limits":
			ownRead.Store(true)
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":"runtime not found"}`)
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, workspaceRead, ownRead
}

func newRuntimeQuotaTestCmd(serverURL, output string) *cobra.Command {
	cmd := newRuntimeDeleteTestCmd(serverURL)
	_ = cmd.Flags().Set("output", output)
	return cmd
}

// runRuntimeQuotaJSON runs `runtime quota --output json` and decodes stdout.
func runRuntimeQuotaJSON(t *testing.T, url string, args ...string) []runtimeQuotaEntry {
	t.Helper()
	out, err := captureRuntimeStdout(t, func() error {
		return runRuntimeQuota(newRuntimeQuotaTestCmd(url, "json"), args)
	})
	if err != nil {
		t.Fatalf("runtime quota %v: %v", args, err)
	}
	var got []runtimeQuotaEntry
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("decode stdout JSON %q: %v", out, err)
	}
	return got
}

// The Runtimes page keeps the snapshot observed last: rate_limits unless
// plan_quota is strictly newer, a tie and an empty rate_limits snapshot
// included. `runtime list` alone shows the stale plan_quota for a runtime
// that moved to rate_limits.
func TestRuntimeQuotaKeepsTheNewerChannel(t *testing.T) {
	isolateRuntimeAPITest(t)
	srv, workspaceRead, ownRead := runtimeQuotaStub(t)

	got := runRuntimeQuotaJSON(t, srv.URL)
	sources := make(map[string]string, len(got))
	for _, entry := range got {
		sources[entry.RuntimeID] = fmt.Sprintf("%s %d", entry.Source, entry.ObservedAt)
		if entry.Source == "" && entry.Quota != nil {
			t.Errorf("%s has no usable snapshot but quota %#v", entry.RuntimeID, entry.Quota)
		}
	}
	want := map[string]string{
		"rt-rate":       "rate_limits 1797778800", // newer than its plan_quota
		"rt-plan":       "plan_quota 1797782400",  // newer than its rate_limits
		"rt-tie":        "rate_limits 1797778800", // a tie keeps rate_limits
		"rt-pools":      "plan_quota 1797778800",  // account pools alone are usable
		"rt-empty":      "plan_quota 1797775200",  // rate_limits without windows
		"rt-unreadable": "plan_quota 1797775200",  // rate_limits without a readable observed_at
		"rt-bare":       " 0",                     // plan_quota without windows or pools
		"rt-none":       " 0",                     // nothing reported
	}
	if !reflect.DeepEqual(sources, want) {
		t.Fatalf("source and observed_at = %#v, want %#v", sources, want)
	}
	if got[0].Name != "Codex" || got[0].Provider != "codex" {
		t.Fatalf("first entry = %s/%s, want the runtime's name and provider", got[0].Name, got[0].Provider)
	}
	if !workspaceRead.Load() || ownRead.Load() {
		t.Fatalf("workspace rate limits read = %v, a runtime's own read = %v; want the workspace endpoint alone", workspaceRead.Load(), ownRead.Load())
	}
}

// One runtime comes from its own endpoint, and its quota is the server's
// snapshot untouched so `--output json` keeps the API's shape.
func TestRuntimeQuotaReadsOneRuntimeFromItsOwnEndpoint(t *testing.T) {
	isolateRuntimeAPITest(t)
	srv, workspaceRead, ownRead := runtimeQuotaStub(t)

	got := runRuntimeQuotaJSON(t, srv.URL, "rt-rate")
	var want map[string]any
	if err := json.Unmarshal([]byte(rateQuotaSnapshot), &want); err != nil {
		t.Fatalf("decode fixture: %v", err)
	}
	if len(got) != 1 || got[0].RuntimeID != "rt-rate" || got[0].Source != "rate_limits" {
		t.Fatalf("entries = %#v, want rt-rate alone on rate_limits", got)
	}
	if !reflect.DeepEqual(got[0].Quota, want) {
		t.Fatalf("quota = %#v, want the server's snapshot as returned: %#v", got[0].Quota, want)
	}
	if workspaceRead.Load() || !ownRead.Load() {
		t.Fatalf("workspace rate limits read = %v, a runtime's own read = %v; want the runtime's own endpoint alone", workspaceRead.Load(), ownRead.Load())
	}
	if got := runRuntimeQuotaJSON(t, srv.URL, "rt-none"); len(got) != 1 || got[0].Source != "" || got[0].Quota != nil {
		t.Fatalf("entries = %#v, want rt-none with a null quota", got)
	}
}

func TestRuntimeQuotaMissingRuntimeFailsWithTheServerError(t *testing.T) {
	isolateRuntimeAPITest(t)
	srv, _, _ := runtimeQuotaStub(t)

	err := runRuntimeQuota(newRuntimeQuotaTestCmd(srv.URL, "json"), []string{"rt-missing"})
	if err == nil || !strings.Contains(err.Error(), "runtime not found") {
		t.Fatalf("error = %v, want the server's not-found answer", err)
	}
}

func TestRuntimeQuotaTableListsWindows(t *testing.T) {
	isolateRuntimeAPITest(t)
	srv, _, _ := runtimeQuotaStub(t)

	out, err := captureRuntimeStdout(t, func() error {
		return runRuntimeQuota(newRuntimeQuotaTestCmd(srv.URL, "table"), nil)
	})
	if err != nil {
		t.Fatalf("runtime quota: %v", err)
	}
	var lines []string
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		lines = append(lines, strings.Join(strings.Fields(line), " "))
	}
	want := strings.Join([]string{
		"RUNTIME PROVIDER SOURCE STATUS WINDOW USED% RESETS AT OBSERVED AT",
		"rt-rate codex rate_limits allowed session 62.5 2026-12-20T18:30:00Z 2026-12-20T15:00:00Z",
		"rt-rate codex rate_limits allowed weekly 81 2026-12-20T15:00:00Z",
		"rt-plan antigravity plan_quota limited gemini 5h 100 2026-12-20T17:00:00Z 2026-12-20T16:00:00Z",
		"rt-tie codex rate_limits weekly 30 2026-12-20T15:00:00Z",
		"rt-pools omp plan_quota ok anthropic/19* 5h 35 2026-12-20T18:00:00Z 2026-12-20T15:00:00Z",
		"rt-pools omp plan_quota exhausted anthropic/ca*9* weekly 100 2026-12-20T15:00:00Z",
		"rt-empty claude plan_quota ok weekly_opus 40 2026-12-20T14:00:00Z",
		"rt-unreadable claude plan_quota ok weekly_sonnet 5 2026-12-20T14:00:00Z",
	}, "\n")
	if got := strings.Join(lines, "\n"); got != want {
		t.Fatalf("table =\n%s\nwant:\n%s", got, want)
	}
}
