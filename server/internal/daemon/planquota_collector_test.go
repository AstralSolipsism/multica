package daemon

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/agent"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func newQuotaLoopTestDaemon() *Daemon {
	return &Daemon{
		cfg:        Config{},
		logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		workspaces: map[string]*workspaceState{"ws-1": {runtimeIDs: []string{"rt-kimi", "rt-codex"}}},
		runtimeIndex: map[string]Runtime{
			"rt-kimi":  {ID: "rt-kimi", Provider: "kimi"},
			"rt-codex": {ID: "rt-codex", Provider: "codex"},
		},
	}
}

func waitForQuotaCondition(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// shortenPlanQuotaCadence makes the debounce and cooldown test-fast.
func shortenPlanQuotaCadence(t *testing.T) {
	t.Helper()
	debounce, cooldown := planQuotaDebounce, planQuotaCooldown
	planQuotaDebounce, planQuotaCooldown = 5*time.Millisecond, 40*time.Millisecond
	t.Cleanup(func() { planQuotaDebounce, planQuotaCooldown = debounce, cooldown })
}

func kimiTestQuota(observedAt int64) *protocol.RuntimePlanQuota {
	return &protocol.RuntimePlanQuota{
		Provider:   kimiQuotaProvider,
		Status:     protocol.PlanQuotaStatusOK,
		ObservedAt: observedAt,
		Source:     protocol.PlanQuotaSourceDaemon,
		Windows:    []protocol.RuntimePlanQuotaWindow{{Name: "primary"}},
	}
}

// startKimiCollector subscribes the kimi request slot the way
// startLabrastroLoops does and serves it until cancel; the returned done
// channel closes when the collector has left.
func startKimiCollector(t *testing.T, d *Daemon, collect planQuotaCollectFunc) (context.CancelFunc, <-chan struct{}) {
	t.Helper()
	requests, _ := d.planQuotaRequests.subscribe(kimiQuotaProvider)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.runPlanQuotaCollector(ctx, kimiQuotaProvider, requests,
			func() []string { return d.runtimeIDsForProvider(kimiQuotaProvider) }, collect)
	}()
	t.Cleanup(func() { cancel(); <-done })
	return cancel, done
}

func cachedQuotaObservedAt(d *Daemon, runtimeID string) (int64, bool) {
	cached, ok := d.planQuotaCache.Load(runtimeID)
	if !ok {
		return 0, false
	}
	return cached.(planQuotaCacheEntry).quota.ObservedAt, true
}

func TestRuntimeIDsForProvider(t *testing.T) {
	d := newQuotaLoopTestDaemon()
	got := d.runtimeIDsForProvider("kimi")
	if len(got) != 1 || got[0] != "rt-kimi" {
		t.Fatalf("kimi ids = %v", got)
	}
	if got := d.runtimeIDsForProvider("codex", "kimi"); len(got) != 2 || got[0] != "rt-codex" || got[1] != "rt-kimi" {
		t.Fatalf("sorted ids = %v", got)
	}
	if got := d.runtimeIDsForProvider("hermes"); len(got) != 0 {
		t.Fatalf("hermes ids = %v", got)
	}
}

// Requests coalesce: however many land before a collection starts, the
// source is observed once and only the provider's runtimes receive it.
func TestRunPlanQuotaCollector_ServesRequestsOnce(t *testing.T) {
	shortenPlanQuotaCadence(t)
	d := newQuotaLoopTestDaemon()
	var calls atomic.Int64
	collect := func(context.Context) (*protocol.RuntimePlanQuota, error) {
		calls.Add(1)
		return kimiTestQuota(time.Now().Unix()), nil
	}
	// The slot exists before the requests, as startLabrastroLoops arranges it.
	requests, _ := d.planQuotaRequests.subscribe(kimiQuotaProvider)
	d.planQuotaRequests.notify(kimiQuotaProvider)
	d.planQuotaRequests.notify(kimiQuotaProvider)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go d.runPlanQuotaCollector(ctx, kimiQuotaProvider, requests,
		func() []string { return d.runtimeIDsForProvider(kimiQuotaProvider) }, collect)

	waitForQuotaCondition(t, "snapshot cached", func() bool {
		_, ok := cachedQuotaObservedAt(d, "rt-kimi")
		return ok
	})
	cancel()
	if calls.Load() != 1 {
		t.Fatalf("collect called %d times, want one observation", calls.Load())
	}
	if _, ok := d.planQuotaCache.Load("rt-codex"); ok {
		t.Fatal("codex runtime received a kimi snapshot")
	}
}

// The idle contract: with no request pending, the collector never touches
// the source, however long it runs.
func TestRunPlanQuotaCollector_IdleCollectsNothing(t *testing.T) {
	d := newQuotaLoopTestDaemon()
	var calls atomic.Int64
	collect := func(context.Context) (*protocol.RuntimePlanQuota, error) {
		calls.Add(1)
		return kimiTestQuota(time.Now().Unix()), nil
	}
	cancel, done := startKimiCollector(t, d, collect)

	time.Sleep(100 * time.Millisecond)
	cancel()
	<-done
	if calls.Load() != 0 {
		t.Fatalf("collect called %d times with no request", calls.Load())
	}
}

func TestRunPlanQuotaCollector_NoTargetsSkipsCollection(t *testing.T) {
	shortenPlanQuotaCadence(t)
	d := newQuotaLoopTestDaemon()
	var calls atomic.Int64
	collect := func(context.Context) (*protocol.RuntimePlanQuota, error) {
		calls.Add(1)
		return nil, nil
	}
	requests, _ := d.planQuotaRequests.subscribe("hermes")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.runPlanQuotaCollector(ctx, "hermes", requests,
			func() []string { return d.runtimeIDsForProvider("hermes") }, collect)
	}()
	d.planQuotaRequests.notify("hermes")

	// No hermes runtime registered: the source must never be observed.
	time.Sleep(100 * time.Millisecond)
	cancel()
	<-done
	if calls.Load() != 0 {
		t.Fatalf("collect called %d times with no target runtimes", calls.Load())
	}
}

func TestRunPlanQuotaCollector_FailureKeepsCache(t *testing.T) {
	shortenPlanQuotaCadence(t)
	d := newQuotaLoopTestDaemon()
	fail := func(context.Context) (*protocol.RuntimePlanQuota, error) {
		return nil, errors.New("source down")
	}
	cancel, done := startKimiCollector(t, d, fail)
	d.planQuotaRequests.notify(kimiQuotaProvider)
	time.Sleep(100 * time.Millisecond)
	cancel()
	<-done
	if _, ok := d.planQuotaCache.Load("rt-kimi"); ok {
		t.Fatal("failed collection populated the cache")
	}
}

// A request that lands inside the cooldown is not lost and not served early:
// exactly one observation follows, once the cooldown has passed.
func TestRunPlanQuotaCollector_CooldownSpacesObservations(t *testing.T) {
	shortenPlanQuotaCadence(t)
	d := newQuotaLoopTestDaemon()
	observed := make(chan time.Time, 8)
	collect := func(context.Context) (*protocol.RuntimePlanQuota, error) {
		observed <- time.Now()
		return kimiTestQuota(time.Now().Unix()), nil
	}
	cancel, done := startKimiCollector(t, d, collect)
	d.planQuotaRequests.notify(kimiQuotaProvider)
	first := <-observed
	// Well inside the cooldown: the request must wait for it to end.
	time.Sleep(5 * time.Millisecond)
	d.planQuotaRequests.notify(kimiQuotaProvider)

	second := <-observed
	cancel()
	<-done
	if gap := second.Sub(first); gap < planQuotaCooldown-planQuotaDebounce {
		t.Fatalf("second observation %v after the first, want at least %v", gap, planQuotaCooldown-planQuotaDebounce)
	}
}

// Re-observing the same balance must not re-stamp the cache: the heartbeat
// then carries the old observed_at and the server's conditional write is a
// no-op instead of a heartbeat-driven rewrite.
func TestRecordRuntimePlanQuota_UnchangedContentKeepsTimestamp(t *testing.T) {
	d := newQuotaLoopTestDaemon()
	observed := time.Now().Add(-time.Hour).Unix()
	d.recordRuntimePlanQuota("rt-kimi", kimiTestQuota(observed))
	d.recordRuntimePlanQuota("rt-kimi", kimiTestQuota(observed+60))

	cached, ok := cachedQuotaObservedAt(d, "rt-kimi")
	if !ok || cached != observed {
		t.Fatalf("unchanged snapshot re-stamped: cached observed_at = %d (present=%v)", cached, ok)
	}

	changed := kimiTestQuota(observed + 120)
	changed.Windows = append(changed.Windows, protocol.RuntimePlanQuotaWindow{Name: "secondary"})
	d.recordRuntimePlanQuota("rt-kimi", changed)
	if cached, _ = cachedQuotaObservedAt(d, "rt-kimi"); cached != observed+120 {
		t.Fatalf("changed snapshot not stored: cached observed_at = %d", cached)
	}
}

// A runtime that joins the local set gets its baseline without any task: the
// runtime-set subscriber asks for it, and a later join does the same.
func TestPlanQuotaRuntimeSetLoop_BaselinesJoinedRuntimes(t *testing.T) {
	shortenPlanQuotaCadence(t)
	d := newQuotaLoopTestDaemon()
	d.runtimeSet = newRuntimeSetWatcher()
	var calls atomic.Int64
	stopKimi, collectorDone := startKimiCollector(t, d, func(context.Context) (*protocol.RuntimePlanQuota, error) {
		calls.Add(1)
		return kimiTestQuota(time.Now().Unix()), nil
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go d.planQuotaRuntimeSetLoop(ctx)

	waitForQuotaCondition(t, "startup baseline", func() bool {
		_, ok := cachedQuotaObservedAt(d, "rt-kimi")
		return ok
	})
	before := calls.Load()
	if before != 1 {
		t.Fatalf("startup baseline took %d observations, want 1", before)
	}

	// A second kimi runtime registers: it has no snapshot yet, so the
	// provider is observed once more and the newcomer is covered.
	d.mu.Lock()
	d.workspaces["ws-1"].runtimeIDs = append(d.workspaces["ws-1"].runtimeIDs, "rt-kimi-2")
	d.runtimeIndex["rt-kimi-2"] = Runtime{ID: "rt-kimi-2", Provider: "kimi"}
	d.mu.Unlock()
	d.notifyRuntimeSetChanged()
	waitForQuotaCondition(t, "joined runtime baselined", func() bool {
		_, ok := cachedQuotaObservedAt(d, "rt-kimi-2")
		return ok
	})
	cancel()
	stopKimi()
	<-collectorDone
}

// A task exit on an omp/kimi runtime requests one observation; other
// providers request nothing.
func TestPrepareTaskLabrastroHooks_RequestsObservationOnExit(t *testing.T) {
	shortenPlanQuotaCadence(t)
	d := newQuotaLoopTestDaemon()
	var calls atomic.Int64
	cancel, done := startKimiCollector(t, d, func(context.Context) (*protocol.RuntimePlanQuota, error) {
		calls.Add(1)
		return kimiTestQuota(time.Now().Unix()), nil
	})

	d.prepareTaskLabrastroHooks(&agent.ExecOptions{}, Task{ID: "task-codex", RuntimeID: "rt-codex"}, d.logger, false)()
	time.Sleep(50 * time.Millisecond)
	if calls.Load() != 0 {
		t.Fatalf("a codex task exit observed the kimi source %d times", calls.Load())
	}

	d.prepareTaskLabrastroHooks(&agent.ExecOptions{}, Task{ID: "task-kimi", RuntimeID: "rt-kimi"}, d.logger, false)()
	waitForQuotaCondition(t, "post-task observation", func() bool {
		_, ok := cachedQuotaObservedAt(d, "rt-kimi")
		return ok
	})
	cancel()
	<-done
}

// A cached snapshot is forwarded verbatim on heartbeats: observed_at is
// never re-stamped, so a silently failing collector still shows as stale
// (the zenmux clear-marker re-stamping was retired with the collector in
// OL-1205 scenario 3).
func TestHeartbeatExtrasFor_SnapshotForwardedAsIs(t *testing.T) {
	d := newQuotaLoopTestDaemon()

	real := &protocol.RuntimePlanQuota{
		Provider:   "kimi",
		Status:     protocol.PlanQuotaStatusOK,
		ObservedAt: time.Now().Add(-time.Hour).Unix(),
		Source:     protocol.PlanQuotaSourceDaemon,
		Windows:    []protocol.RuntimePlanQuotaWindow{{Name: "primary"}},
	}
	d.recordRuntimePlanQuota("rt-kimi", real)
	extras := d.heartbeatExtrasFor("rt-kimi")
	if extras.PlanQuota == nil {
		t.Fatal("snapshot not attached to heartbeat")
	}
	if extras.PlanQuota.ObservedAt != real.ObservedAt {
		t.Fatal("snapshot re-stamped — collector failure would be masked")
	}
}
