package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// TestClient_SendHeartbeatBody pins the heartbeat wire body: the optional
// plan_quota attachment appears only when present, and the pre-feature
// fields are unchanged.
func TestClient_SendHeartbeatBody(t *testing.T) {
	t.Run("with extras", func(t *testing.T) {
		var body map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/daemon/heartbeat" {
				t.Errorf("path = %q, want /api/daemon/heartbeat", r.URL.Path)
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("decode body: %v", err)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		}))
		defer srv.Close()

		used := 42.5
		minutes := int64(300)
		resets := int64(1757000000)
		cpuPercent := 42.0
		memPercent := 68.0
		extras := HeartbeatExtras{
			PlanQuota: &protocol.RuntimePlanQuota{
				Provider: "codex",
				Status:   protocol.PlanQuotaStatusOK,
				Windows: []protocol.RuntimePlanQuotaWindow{
					{Name: "primary", UsedPercent: &used, WindowMinutes: &minutes, ResetsAt: &resets},
				},
				ObservedAt: 1757000100,
				Source:     protocol.PlanQuotaSourceDaemon,
			},
			Metrics: &protocol.HostMetrics{
				CPUPercent:    &cpuPercent,
				MemoryPercent: &memPercent,
				CapturedAt:    1757000100,
			},
			ThinkingAdapt: &protocol.ThinkingAdaptSnapshot{
				Status:        "available",
				ActiveSource:  "opencode-free",
				LastLatencyMS: 290,
				DecisionsOK:   8,
			},
		}

		c := NewClient(srv.URL)
		c.SetToken("tok")
		resp, err := c.SendHeartbeat(context.Background(), "runtime-1", "", extras)
		if err != nil {
			t.Fatalf("SendHeartbeat: %v", err)
		}
		if resp == nil || resp.Status != "ok" {
			t.Fatalf("resp = %+v, want status ok", resp)
		}

		if body["runtime_id"] != "runtime-1" || body["supports_batch_import"] != true {
			t.Fatalf("base fields = %v", body)
		}
		planQuota, ok := body["plan_quota"].(map[string]any)
		if !ok {
			t.Fatalf("plan_quota missing or wrong type: %v", body)
		}
		if planQuota["provider"] != "codex" || planQuota["status"] != "ok" || planQuota["source"] != "daemon" {
			t.Fatalf("plan_quota identity fields = %v", planQuota)
		}
		if planQuota["observed_at"] != float64(1757000100) {
			t.Fatalf("plan_quota.observed_at = %v", planQuota["observed_at"])
		}
		windows, ok := planQuota["windows"].([]any)
		if !ok || len(windows) != 1 {
			t.Fatalf("plan_quota.windows = %v", planQuota["windows"])
		}
		window := windows[0].(map[string]any)
		if window["name"] != "primary" || window["used_percent"] != 42.5 ||
			window["window_minutes"] != float64(300) || window["resets_at"] != float64(1757000000) {
			t.Fatalf("window = %v", window)
		}
		metrics, ok := body["metrics"].(map[string]any)
		if !ok {
			t.Fatalf("metrics missing or wrong type: %v", body)
		}
		if metrics["cpu_percent"] != 42.0 || metrics["memory_percent"] != 68.0 ||
			metrics["captured_at"] != float64(1757000100) {
			t.Fatalf("metrics = %v", metrics)
		}
		adapt, ok := body["thinking_adapt"].(map[string]any)
		if !ok {
			t.Fatalf("thinking_adapt missing or wrong type: %v", body)
		}
		if adapt["status"] != "available" || adapt["active_source"] != "opencode-free" ||
			adapt["decisions_ok"] != float64(8) || adapt["last_latency_ms"] != float64(290) {
			t.Fatalf("thinking_adapt = %v", adapt)
		}
	})

	t.Run("zero extras omit the field", func(t *testing.T) {
		var body map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("decode body: %v", err)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		}))
		defer srv.Close()

		c := NewClient(srv.URL)
		if _, err := c.SendHeartbeat(context.Background(), "runtime-1", "", HeartbeatExtras{}); err != nil {
			t.Fatalf("SendHeartbeat: %v", err)
		}
		if _, present := body["plan_quota"]; present {
			t.Fatalf("plan_quota present with zero extras: %v", body)
		}
		if _, present := body["metrics"]; present {
			t.Fatalf("metrics present with zero extras: %v", body)
		}
		if _, present := body["thinking_adapt"]; present {
			t.Fatalf("thinking_adapt present with zero extras: %v", body)
		}
	})
}

func TestClient_IdentityHeaders_PostJSONLabrastro(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("X-Client-Platform"); got != "daemon" {
			t.Errorf("expected X-Client-Platform daemon, got %q", got)
		}
		if got := r.Header.Get("X-Client-Version"); got != "9.9.9" {
			t.Errorf("expected X-Client-Version 9.9.9, got %q", got)
		}
		if got := r.Header.Get("X-Client-OS"); got != normalizeGOOS(runtime.GOOS) {
			t.Errorf("expected X-Client-OS %q, got %q", normalizeGOOS(runtime.GOOS), got)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer tok" {
			t.Errorf("expected Authorization Bearer tok, got %q", got)
		}
		capabilities := make(map[string]bool)
		for _, capability := range strings.Split(r.Header.Get("X-Client-Capabilities"), ",") {
			capabilities[strings.TrimSpace(capability)] = true
		}
		for _, want := range []string{
			protocol.DaemonCapabilityCLICommentSteerV1,
			protocol.DaemonCapabilityThinkingAdaptV1,
			protocol.DaemonCapabilityYouShouldKnowV1,
		} {
			if !capabilities[want] {
				t.Errorf("X-Client-Capabilities missing %q: %v", want, capabilities)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"ok": "1"})
	}))
	defer srv.Close()

	c := NewClient(srv.URL)
	c.SetToken("tok")
	c.SetVersion("9.9.9")

	if err := c.postJSON(context.Background(), "/api/daemon/test", map[string]any{}, nil); err != nil {
		t.Fatalf("postJSON: %v", err)
	}
}

func TestGithubStarRelayNotAdvertised(t *testing.T) {
	if slices.Contains(daemonCommonCapabilities(), protocol.DaemonCapabilityGithubStarV1) {
		t.Fatal("unexpected GitHub star relay capability")
	}
}
