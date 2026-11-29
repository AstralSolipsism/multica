package handler

import (
	"context"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/daemonws"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestValidateHostMetrics(t *testing.T) {
	t.Parallel()
	now := time.Now()

	t.Run("nil percents and real zeros accepted", func(t *testing.T) {
		t.Parallel()
		if err := validateHostMetrics(hostMetricsSample(nil, nil, now.Unix()), now); err != nil {
			t.Fatalf("nil percents: %v", err)
		}
		if err := validateHostMetrics(hostMetricsSample(f64(0), f64(0), now.Unix()), now); err != nil {
			t.Fatalf("real zeros: %v", err)
		}
	})

	t.Run("percentage out of range", func(t *testing.T) {
		t.Parallel()
		if err := validateHostMetrics(hostMetricsSample(f64(-1), nil, now.Unix()), now); err == nil {
			t.Fatal("negative cpu accepted")
		}
		if err := validateHostMetrics(hostMetricsSample(nil, f64(101), now.Unix()), now); err == nil {
			t.Fatal("over-100 memory accepted")
		}
	})

	t.Run("captured_at required and future-bounded", func(t *testing.T) {
		t.Parallel()
		if err := validateHostMetrics(hostMetricsSample(nil, nil, 0), now); err == nil {
			t.Fatal("missing captured_at accepted")
		}
		if err := validateHostMetrics(hostMetricsSample(nil, nil, now.Add(hostMetricsMaxFutureSkew).Unix()), now); err != nil {
			t.Fatalf("boundary skew rejected: %v", err)
		}
		if err := validateHostMetrics(hostMetricsSample(nil, nil, now.Add(hostMetricsMaxFutureSkew+time.Minute).Unix()), now); err == nil {
			t.Fatal("far-future captured_at accepted")
		}
	})
}

func TestHostMetricsPublishTracker(t *testing.T) {
	t.Parallel()
	tracker := newHostMetricsPublishTracker()
	now := time.Now()

	// First content for a machine publishes immediately.
	if !tracker.shouldPublish("ws:d", "10|68", now) {
		t.Fatal("first publish suppressed")
	}
	// A change inside the window is deferred (not dropped — see below).
	if tracker.shouldPublish("ws:d", "95|68", now.Add(hostMetricsPublishMinInterval-time.Second)) {
		t.Fatal("change inside the interval allowed")
	}
	// A different machine is independent.
	if !tracker.shouldPublish("ws:other", "95|68", now.Add(time.Second)) {
		t.Fatal("other machine suppressed by first machine's publish")
	}
	// The deferred change is re-offered by the next beat after the window
	// and publishes then — the latest content is never lost. The boundary
	// itself counts as past the window (jitter at exactly 15s must fire).
	if !tracker.shouldPublish("ws:d", "95|68", now.Add(hostMetricsPublishMinInterval)) {
		t.Fatal("deferred change not re-published at the window boundary")
	}
	// After the re-publish, the tracker holds the new content.
	if tracker.shouldPublish("ws:d", "95|68", now.Add(hostMetricsPublishMinInterval+time.Second)) {
		t.Fatal("content re-announced after the deferred publish")
	}

	// Steady machine: beats every 15s with unchanged content stay silent
	// indefinitely.
	if !tracker.shouldPublish("ws:steady", "10|68", now) {
		t.Fatal("steady machine: first publish suppressed")
	}
	for i := 1; i <= 8; i++ {
		if tracker.shouldPublish("ws:steady", "10|68", now.Add(time.Duration(i)*15*time.Second)) {
			t.Fatalf("steady machine re-announced unchanged content at beat %d", i)
		}
	}

	// Recovery: the same content after a beat gap beyond the store TTL must
	// re-announce — the stored sample expired, so clients currently render
	// "not reported" and need the event when sampling resumes.
	if !tracker.shouldPublish("ws:gap", "10|68", now) {
		t.Fatal("gap machine: first publish suppressed")
	}
	if tracker.shouldPublish("ws:gap", "10|68", now.Add(15*time.Second)) {
		t.Fatal("gap machine re-announced unchanged content")
	}
	if !tracker.shouldPublish("ws:gap", "10|68", now.Add(15*time.Second+machineMetricsTTL+time.Second)) {
		t.Fatal("resumed sample after a TTL-expiry gap not announced")
	}
	if tracker.shouldPublish("ws:gap", "10|68", now.Add(30*time.Second+machineMetricsTTL+time.Second)) {
		t.Fatal("post-recovery steady beat re-announced")
	}

	// Idle entries are swept on use so the map stays bounded.
	tracker.machines["ws:ancient"] = hostMetricsMachinePublication{publishedAt: now.Add(-2 * time.Hour), publishedKey: "1|1"}
	tracker.shouldPublish("ws:sweep", "1|1", now.Add(time.Hour))
	if _, ok := tracker.machines["ws:ancient"]; ok {
		t.Fatal("idle entry survived a sweep")
	}
}

// TestStoreHeartbeatMetricsRecoveryAfterExpiry drives the round-3 review
// scenario against a REAL Redis store: a machine publishes its sample, beats
// keep flowing with unchanged content (silent), the sampler then pauses so
// the store entry expires, and when sampling resumes with the SAME load the
// server must announce again — clients have been rendering "not reported"
// since the expiry and no content change will ever come. The TTL expiry is
// simulated by deleting the key (the tracker side uses the injected clock).
func TestStoreHeartbeatMetricsRecoveryAfterExpiry(t *testing.T) {
	rdb := newRedisTestClient(t)
	bus := events.New()
	var published []string
	bus.SubscribeAll(func(event events.Event) { published = append(published, event.Type) })
	h := &Handler{
		Bus:                 bus,
		MachineMetricsStore: NewRedisMachineMetricsStore(rdb),
		hostMetricsPublish:  newHostMetricsPublishTracker(),
	}
	ctx := context.Background()
	now := time.Now()
	ref := MachineRef{WorkspaceID: "ws-recovery", DaemonID: "daemon-recovery"}
	sample := hostMetricsSample(f64(42), f64(68), now.Unix())

	// t0: first sample publishes; steady beats re-announce nothing.
	h.storeHeartbeatMetricsAt(ctx, ref.WorkspaceID, ref.DaemonID, sample, now)
	if len(published) != 1 || published[0] != protocol.EventRuntimeTelemetryUpdated {
		t.Fatalf("published = %v, want one %s", published, protocol.EventRuntimeTelemetryUpdated)
	}
	for _, delta := range []time.Duration{15 * time.Second, 30 * time.Second, 45 * time.Second} {
		steady := hostMetricsSample(f64(42), f64(68), now.Add(delta).Unix())
		h.storeHeartbeatMetricsAt(ctx, ref.WorkspaceID, ref.DaemonID, steady, now.Add(delta))
	}
	if len(published) != 1 {
		t.Fatalf("steady beats re-announced: published = %v", published)
	}

	// The sampler pauses: no metrics-carrying beats, and the store entry
	// expires (as its TTL would do 90s past the last write).
	if err := rdb.Del(ctx, machineMetricsKey(ref)).Err(); err != nil {
		t.Fatalf("del: %v", err)
	}

	// Sampling resumes 150s later with the SAME load: the last accepted beat
	// was 105s ago — beyond the store TTL — so the backend must announce
	// again even though the content is unchanged.
	resumed := hostMetricsSample(f64(42), f64(68), now.Add(150*time.Second).Unix())
	h.storeHeartbeatMetricsAt(ctx, ref.WorkspaceID, ref.DaemonID, resumed, now.Add(150*time.Second))
	if len(published) != 2 {
		t.Fatalf("recovery after TTL expiry not announced: published = %v", published)
	}

	// And the recovered machine is steady-silent again afterwards.
	steady := hostMetricsSample(f64(42), f64(68), now.Add(165*time.Second).Unix())
	h.storeHeartbeatMetricsAt(ctx, ref.WorkspaceID, ref.DaemonID, steady, now.Add(165*time.Second))
	if len(published) != 2 {
		t.Fatalf("post-recovery beat re-announced: published = %v", published)
	}
}

// hostMetricsRuntime inserts a runtime row on a specific daemon id so one
// daemon can host several runtimes in a test. The provider varies per call
// because (workspace_id, daemon_id, provider) is unique.
func hostMetricsRuntime(t *testing.T, daemonID, name string) string {
	t.Helper()
	return dbfx.Runtime(t, name, testutil.Cols{
		"daemon_id":    daemonID,
		"runtime_mode": "local",
		"provider":     fmt.Sprintf("metrics-provider-%d", time.Now().UnixNano()),
		"device_info":  "Host Metrics Test",
	})
}

// newHostMetricsTestHandler returns a shallow copy of the shared test
// handler wired to a real Redis machine-metrics store plus an event capture.
func newHostMetricsTestHandler(t *testing.T) (*Handler, *[]string) {
	t.Helper()
	rdb := newRedisTestClient(t)
	h := *testHandler
	h.MachineMetricsStore = NewRedisMachineMetricsStore(rdb)
	h.hostMetricsPublish = newHostMetricsPublishTracker()
	bus := events.New()
	var published []string
	bus.SubscribeAll(func(event events.Event) { published = append(published, event.Type) })
	h.Bus = bus
	return &h, &published
}

func heartbeatMetricsBody(runtimeID string, cpu float64, capturedAt int64) map[string]any {
	return map[string]any{
		"runtime_id": runtimeID,
		"metrics": map[string]any{
			"cpu_percent":    cpu,
			"memory_percent": 68,
			"captured_at":    capturedAt,
		},
	}
}

// TestDaemonHeartbeatMetrics covers the HTTP heartbeat path: the sample is
// stored under (workspace, daemon) from the runtime row, N runtimes of one
// daemon produce exactly one write and one broadcast per cycle, and a bad
// payload drops the field while the beat is still acked.
func TestDaemonHeartbeatMetrics(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	now := time.Now().Unix()

	t.Run("stored under the runtime row's workspace and daemon", func(t *testing.T) {
		h, published := newHostMetricsTestHandler(t)
		daemonID := fmt.Sprintf("metrics-daemon-%d", time.Now().UnixNano())
		runtimeID := hostMetricsRuntime(t, daemonID, "metrics-runtime-a")

		req := newDaemonTokenRequest(http.MethodPost, "/api/daemon/heartbeat",
			heartbeatMetricsBody(runtimeID, 42, now), testWorkspaceID, daemonID)
		testutil.Call(t, h.DaemonHeartbeat, req).Want(http.StatusOK)

		got := h.MachineMetricsStore.GetBatch(context.Background(),
			[]MachineRef{{WorkspaceID: testWorkspaceID, DaemonID: daemonID}})
		sample := got[MachineRef{WorkspaceID: testWorkspaceID, DaemonID: daemonID}]
		if sample == nil || sample.CPUPercent == nil || *sample.CPUPercent != 42 {
			t.Fatalf("stored sample = %+v", sample)
		}
		if len(*published) != 1 || (*published)[0] != protocol.EventRuntimeTelemetryUpdated {
			t.Fatalf("published = %v, want one %s", *published, protocol.EventRuntimeTelemetryUpdated)
		}
	})

	t.Run("three runtimes of one daemon write once per cycle", func(t *testing.T) {
		h, published := newHostMetricsTestHandler(t)
		daemonID := fmt.Sprintf("metrics-daemon-%d", time.Now().UnixNano())
		runtimeIDs := make([]string, 3)
		for i := range runtimeIDs {
			runtimeIDs[i] = hostMetricsRuntime(t, daemonID, fmt.Sprintf("metrics-runtime-%c", 'a'+i))
		}

		// Every runtime heartbeats with the same sampler output (same
		// captured_at): the first beat writes, the rest are no-ops.
		for _, runtimeID := range runtimeIDs {
			req := newDaemonTokenRequest(http.MethodPost, "/api/daemon/heartbeat",
				heartbeatMetricsBody(runtimeID, 42, now), testWorkspaceID, daemonID)
			testutil.Call(t, h.DaemonHeartbeat, req).Want(http.StatusOK)
		}
		if len(*published) != 1 {
			t.Fatalf("published = %v, want exactly one broadcast for the cycle", *published)
		}

		// Next cycle with unchanged rounded content: still no broadcast.
		for _, runtimeID := range runtimeIDs {
			req := newDaemonTokenRequest(http.MethodPost, "/api/daemon/heartbeat",
				heartbeatMetricsBody(runtimeID, 42.4, now+15), testWorkspaceID, daemonID)
			testutil.Call(t, h.DaemonHeartbeat, req).Want(http.StatusOK)
		}
		got := h.MachineMetricsStore.GetBatch(context.Background(),
			[]MachineRef{{WorkspaceID: testWorkspaceID, DaemonID: daemonID}})
		if sample := got[MachineRef{WorkspaceID: testWorkspaceID, DaemonID: daemonID}]; sample == nil || sample.CapturedAt != now+15 {
			t.Fatalf("sample after refresh = %+v, want captured_at %d", sample, now+15)
		}
		if len(*published) != 1 {
			t.Fatalf("published after freshness refresh = %v, want still one", *published)
		}
	})

	t.Run("invalid metrics dropped, beat still acked", func(t *testing.T) {
		h, _ := newHostMetricsTestHandler(t)
		daemonID := fmt.Sprintf("metrics-daemon-%d", time.Now().UnixNano())
		runtimeID := hostMetricsRuntime(t, daemonID, "metrics-runtime-bad")

		for _, metrics := range []map[string]any{
			{"cpu_percent": 101, "captured_at": now},
			{"cpu_percent": 42},                            // missing captured_at
			{"cpu_percent": 42, "captured_at": now + 7200}, // far future
		} {
			req := newDaemonTokenRequest(http.MethodPost, "/api/daemon/heartbeat",
				map[string]any{"runtime_id": runtimeID, "metrics": metrics}, testWorkspaceID, daemonID)
			testutil.Call(t, h.DaemonHeartbeat, req).Want(http.StatusOK)
		}
		got := h.MachineMetricsStore.GetBatch(context.Background(),
			[]MachineRef{{WorkspaceID: testWorkspaceID, DaemonID: daemonID}})
		if len(got) != 0 {
			t.Fatalf("invalid metrics stored: %v", got)
		}
	})
}

// TestHandleDaemonWSHeartbeatMetrics covers the WebSocket twin: the machine
// is keyed by the lease's workspace plus the runtime row's daemon id — the
// connection's authenticated identity carries no daemon id when the daemon
// heartbeats with a user PAT, which is the common case.
func TestHandleDaemonWSHeartbeatMetrics(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h, published := newHostMetricsTestHandler(t)

	daemonID := fmt.Sprintf("metrics-ws-daemon-%d", time.Now().UnixNano())
	runtimeID := hostMetricsRuntime(t, daemonID, "metrics-ws-runtime")
	identity := daemonws.ClientIdentity{
		WorkspaceID: testWorkspaceID,
		// DaemonID intentionally empty: user-PAT daemon connections.
		RuntimeLeases: map[string]*daemonws.RuntimeLease{
			runtimeID: daemonws.NewRuntimeLease(testWorkspaceID, "online", time.Now(), true).WithDaemonID(daemonID),
		},
	}
	cpu := 55.0
	payload := protocol.DaemonHeartbeatRequestPayload{
		RuntimeID: runtimeID,
		Metrics:   hostMetricsSample(&cpu, nil, time.Now().Unix()),
	}
	ack, err := h.HandleDaemonWSHeartbeat(context.Background(), identity, payload.RuntimeID, payload)
	if err != nil {
		t.Fatalf("HandleDaemonWSHeartbeat: %v", err)
	}
	if ack == nil || ack.Status != "ok" {
		t.Fatalf("ack = %+v", ack)
	}

	got := h.MachineMetricsStore.GetBatch(context.Background(),
		[]MachineRef{{WorkspaceID: testWorkspaceID, DaemonID: daemonID}})
	sample := got[MachineRef{WorkspaceID: testWorkspaceID, DaemonID: daemonID}]
	if sample == nil || sample.CPUPercent == nil || *sample.CPUPercent != 55 {
		t.Fatalf("stored sample = %+v", sample)
	}
	if len(*published) != 1 || (*published)[0] != protocol.EventRuntimeTelemetryUpdated {
		t.Fatalf("published = %v, want one %s", *published, protocol.EventRuntimeTelemetryUpdated)
	}
}

// TestListAgentRuntimesSystemStats covers the read side: fresh vs stale
// samples, runtimes without a daemon id, and machines with nothing
// reported.
func TestListAgentRuntimesSystemStats(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h, _ := newHostMetricsTestHandler(t)
	now := time.Now()

	freshDaemon := fmt.Sprintf("metrics-list-fresh-%d", now.UnixNano())
	staleDaemon := fmt.Sprintf("metrics-list-stale-%d", now.UnixNano())
	quietDaemon := fmt.Sprintf("metrics-list-quiet-%d", now.UnixNano())
	freshRuntime := hostMetricsRuntime(t, freshDaemon, "metrics-list-fresh")
	staleRuntime := hostMetricsRuntime(t, staleDaemon, "metrics-list-stale")
	quietRuntime := hostMetricsRuntime(t, quietDaemon, "metrics-list-quiet")

	// Fresh and stale samples land directly in the store; a foreign
	// workspace's sample on a colliding daemon id must not leak in.
	if _, _, err := h.MachineMetricsStore.PutIfNewer(context.Background(),
		MachineRef{WorkspaceID: testWorkspaceID, DaemonID: freshDaemon},
		hostMetricsSample(f64(42), f64(68), now.Unix())); err != nil {
		t.Fatalf("seed fresh: %v", err)
	}
	if _, _, err := h.MachineMetricsStore.PutIfNewer(context.Background(),
		MachineRef{WorkspaceID: testWorkspaceID, DaemonID: staleDaemon},
		hostMetricsSample(f64(7), nil, now.Add(-time.Minute).Unix())); err != nil {
		t.Fatalf("seed stale: %v", err)
	}
	if _, _, err := h.MachineMetricsStore.PutIfNewer(context.Background(),
		MachineRef{WorkspaceID: "00000000-0000-0000-0000-000000000000", DaemonID: quietDaemon},
		hostMetricsSample(f64(99), nil, now.Unix())); err != nil {
		t.Fatalf("seed foreign: %v", err)
	}

	w := testutil.Call(t, h.ListAgentRuntimes,
		newRequestAs(testUserID, http.MethodGet, "/api/runtimes", nil),
	).Want(http.StatusOK)
	var runtimes []AgentRuntimeResponse
	w.JSON(&runtimes)

	byID := map[string]AgentRuntimeResponse{}
	for _, rt := range runtimes {
		byID[rt.ID] = rt
	}

	fresh := byID[freshRuntime].SystemStats
	if fresh == nil || fresh.CPUPercent == nil || *fresh.CPUPercent != 42 || fresh.Stale {
		t.Fatalf("fresh runtime system_stats = %+v", fresh)
	}
	stale := byID[staleRuntime].SystemStats
	if stale == nil || !stale.Stale {
		t.Fatalf("stale runtime system_stats = %+v, want stale=true", stale)
	}
	if quiet := byID[quietRuntime].SystemStats; quiet != nil {
		t.Fatalf("quiet runtime system_stats = %+v, want nil (foreign workspace sample must not leak)", quiet)
	}
}
