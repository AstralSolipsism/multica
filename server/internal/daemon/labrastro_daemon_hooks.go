package daemon

import (
	"context"
	"log/slog"
	"sync"

	"github.com/multica-ai/multica/server/pkg/agent"
)

type daemonLabrastroState struct {
	nativeMediaMu        sync.Mutex
	nativeMediaExecutors map[string]mediaExecutor
	nativeMediaVerdicts  map[string]nativeMediaVerdict

	// mediaAvailable routes the server's daemon:media_available hint to
	// every media worker of one workspace (keyed by workspace id).
	mediaAvailable taskTerminalSignals

	// planQuotaCache holds the latest OMP and Kimi samples for heartbeat
	// delivery. Entries expire when a runtime leaves the local set.
	planQuotaCache sync.Map

	// planQuotaRequests hands the plan-quota collectors their refresh
	// requests: one provider-keyed slot, so task exits that land close
	// together collapse into one pending observation.
	planQuotaRequests taskSupplementSignals

	// hostMetrics samples the daemon host's CPU/memory on a timer; every
	// runtime heartbeat attaches the same latest sample when it is fresh.
	// Started by Run.
	hostMetrics *hostMetricsSampler
}

func (d *Daemon) initLabrastro() {
	d.hostMetrics = newHostMetricsSampler(d.logger)
}

func (d *Daemon) startLabrastroLoops(ctx context.Context, cancel context.CancelFunc) func() {
	// Host CPU/memory sampler feeding the heartbeat's metrics attachment.
	// The sampler was constructed in New, before any heartbeat reader could
	// start; only its goroutine launches here, so heartbeats simply omit the
	// field until the first sample lands.
	go d.hostMetrics.run(ctx)

	// Plan-quota collectors feed the heartbeat plan_quota channel for
	// providers whose quota lives behind a programmatic API rather
	// than inside the agent session. They observe on request only — when a
	// runtime of theirs registers and after a task on it exits — never on a
	// timer, so an idle daemon makes no provider request at all.
	// Kimi probes its local Server API and self-gates on the token file and
	// a registered kimi runtime; OMP shells out to the host's
	// `omp usage --json --redact` for its multi-vendor account pools.
	// The request slots exist before any goroutine can signal them: a nudge
	// that lands on a missing slot is dropped by design.
	kimiRequests, _ := d.planQuotaRequests.subscribe(kimiQuotaProvider)
	ompRequests, _ := d.planQuotaRequests.subscribe(ompQuotaProvider)
	go d.kimiPlanQuotaLoop(ctx, kimiRequests)
	go d.ompPlanQuotaLoop(ctx, ompRequests)
	go d.planQuotaRuntimeSetLoop(ctx)
	mediaDone := make(chan struct{})
	go func() { defer close(mediaDone); d.mediaLoop(ctx) }()
	return func() { cancel(); <-mediaDone }
}

func (d *Daemon) prepareTaskLabrastroHooks(execOpts *agent.ExecOptions, task Task, taskLog *slog.Logger, youShouldKnow bool) func() {
	flushTips := func() {}
	if youShouldKnow {
		execOpts.OnYouShouldKnow, flushTips = d.youShouldKnowReporter(task.ID, taskLog)
	}
	return func() {
		flushTips()
		// The run just changed the account's balance, however it ended:
		// request one observation (debounced and rate-limited by the
		// collector). The write itself happens off the task path.
		d.requestPlanQuotaRefresh(task.RuntimeID)
	}
}
