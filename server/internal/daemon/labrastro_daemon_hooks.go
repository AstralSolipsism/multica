package daemon

import (
	"context"
	"log/slog"
	"sync"

	"github.com/multica-ai/multica/server/internal/daemon/jev"
	"github.com/multica-ai/multica/server/internal/daemon/jevsample"
	"github.com/multica-ai/multica/server/internal/daemon/media"
	"github.com/multica-ai/multica/server/pkg/agent"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type daemonLabrastroState struct {
	jevClient  *jev.Client
	jevSamples *jevsample.Collector

	nativeMediaMu        sync.Mutex
	nativeMediaExecutors map[string]media.Executor
	nativeMediaVerdicts  map[string]nativeMediaVerdict

	// planQuotaCache holds each runtime's latest observed provider
	// plan/rate-limit snapshot (runtimeID -> planQuotaCacheEntry), recorded
	// at task completion (agent backends that report one) or by a quota
	// collector, and attached to that
	// runtime's next heartbeat. Entries are deleted when the runtime leaves
	// the local set.
	planQuotaCache sync.Map

	// antigravityQuotaDiagMu guards antigravityQuotaDiag, the plan-quota
	// probe's last-attempt record surfaced on /health — the one visible trace
	// of a probe degradation that is silent everywhere else.
	antigravityQuotaDiagMu sync.Mutex
	antigravityQuotaDiag   antigravityQuotaDiagnostics

	// hostMetrics samples the daemon host's CPU/memory on a timer; every
	// runtime heartbeat attaches the same latest sample when it is fresh.
	// Started by Run.
	hostMetrics *hostMetricsSampler

	// jevProbe keeps the Jev snapshot fresh between adaptive decisions
	// (contract §3): one Probe per 10 idle minutes, only after real use.
	// Started by Run.
	jevProbe *jevProbeScheduler

	// stepEffort holds the live per-step effort runs (thinking-decision
	// endpoint), keyed by task id and reached through the same task-scoped
	// bearer tokens as repoCheckoutTasks.
	stepEffort stepEffortRuns
}

func (d *Daemon) initLabrastro() {
	d.initThinkingHooks()
	d.hostMetrics = newHostMetricsSampler(d.logger)
}

func (d *Daemon) startLabrastroLoops(ctx context.Context, cancel context.CancelFunc) func() {
	// Host CPU/memory sampler feeding the heartbeat's metrics attachment.
	// The sampler was constructed in New, before any heartbeat reader could
	// start; only its goroutine launches here, so heartbeats simply omit the
	// field until the first sample lands.
	go d.hostMetrics.run(ctx)

	// Jev health probing (contract §3): one business-content-free probe per
	// 10 idle minutes, only on daemons that already used adaptive thinking.
	go d.jevProbeLoop(ctx)

	// Plan-quota collectors feed the heartbeat plan_quota channel for
	// providers whose quota lives behind a programmatic API rather
	// than inside the agent session. Kimi probes its local Server API and
	// self-gates on the token file and a registered kimi runtime.
	go d.kimiPlanQuotaLoop(ctx)
	// Antigravity polls Google's remote API using the CLI-managed OAuth
	// token; it no longer needs a running task or a local language server.
	go d.antigravityPlanQuotaLoop(ctx)
	// OMP shells out to the host's `omp usage --json --redact` for its
	// multi-vendor account pools.
	go d.ompPlanQuotaLoop(ctx)
	mediaDone := make(chan struct{})
	go func() { defer close(mediaDone); d.mediaLoop(ctx) }()
	return func() { cancel(); <-mediaDone }
}

func (d *Daemon) prepareTaskLabrastroHooks(execOpts *agent.ExecOptions, task Task, taskLog *slog.Logger, youShouldKnow bool) func() {
	execOpts.OnPlanQuota = func(quota *protocol.RuntimePlanQuota) {
		d.recordTaskPlanQuota(task.RuntimeID, quota)
	}
	flushTips := func() {}
	if youShouldKnow {
		execOpts.OnYouShouldKnow, flushTips = d.youShouldKnowReporter(task.ID, taskLog)
	}
	if stepEffortRun, ok := d.stepEffort.get(task.ID); ok {
		execOpts.OnEffortEffect = stepEffortRun.observeEffect
		execOpts.OnPerTurnEffort = d.perTurnEffortCallback(task.ID)
	}
	return flushTips
}
