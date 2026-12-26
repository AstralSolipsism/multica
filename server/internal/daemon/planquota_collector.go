package daemon

import (
	"context"
	"reflect"
	"sort"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// Plan-quota collectors: daemon-integrated observers that turn programmatic
// provider APIs (Kimi Code's local Server API, OMP's local usage CLI) into
// protocol.RuntimePlanQuota snapshots. They are event-driven: a provider is
// observed when one of its runtimes first joins the local set and again
// after a task on it exits. Nothing polls while the machine is idle, so an
// unused account costs its provider no requests. Snapshots flow through the
// existing planQuotaCache -> heartbeat plan_quota channel; no new wire
// surface is added. Credentials are read from daemon-local configuration and
// sent only to their provider endpoint, never to the Multica server — the
// snapshot shape carries no account ids, plan names, credit balances, or
// tokens by construction.
//
// Failure semantics are fail-soft everywhere: a collector that cannot reach
// its data source leaves the cache as it was, so the runtime keeps its last
// observation or renders "not reported" (never observed). Collector problems
// must never block or crash the daemon's main loops.

// Variables so tests can shorten them.
var (
	// planQuotaDebounce merges the exits of tasks that finish close together
	// into one observation.
	planQuotaDebounce = 5 * time.Second
	// planQuotaCooldown is the minimum spacing between two observations of one
	// provider, however many tasks exit in between.
	planQuotaCooldown = time.Minute
)

// planQuotaProviders are the providers whose quota lives behind a
// programmatic API rather than inside the agent session.
var planQuotaProviders = []string{kimiQuotaProvider, ompQuotaProvider}

// planQuotaCollectFunc observes one source once and returns the normalized
// snapshot, or an error when the source is unreachable / drifted / unhappy.
type planQuotaCollectFunc func(ctx context.Context) (*protocol.RuntimePlanQuota, error)

// planQuotaTargetFunc resolves the runtime ids a snapshot applies to at each
// observation: every local runtime of the provider.
type planQuotaTargetFunc func() []string

// requestPlanQuotaRefresh asks for one observation of the provider behind
// runtimeID. Non-blocking; requests for one provider coalesce.
func (d *Daemon) requestPlanQuotaRefresh(runtimeID string) {
	if rt := d.findRuntime(runtimeID); rt != nil {
		d.planQuotaRequests.notify(rt.Provider)
	}
}

// runPlanQuotaCollector serves one provider. Each pending request becomes one
// observation of the source — one per machine no matter how many runtimes
// share the account — stored for every target so their next heartbeats carry
// it. A request that arrives during an observation or the cooldown that
// follows it stays pending and is served once the cooldown ends.
func (d *Daemon) runPlanQuotaCollector(
	ctx context.Context,
	name string,
	requests <-chan struct{},
	targetsOf planQuotaTargetFunc,
	collect planQuotaCollectFunc,
) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-requests:
		}
		if !waitContext(ctx, planQuotaDebounce) {
			return
		}
		// Exits inside the debounce window share this observation.
		select {
		case <-requests:
		default:
		}
		d.observePlanQuota(ctx, name, targetsOf, collect)
		if !waitContext(ctx, planQuotaCooldown) {
			return
		}
	}
}

func (d *Daemon) observePlanQuota(ctx context.Context, name string, targetsOf planQuotaTargetFunc, collect planQuotaCollectFunc) {
	targets := targetsOf()
	if len(targets) == 0 {
		// No runtime on this daemon is backed by this source: skip the
		// observation entirely (also keeps unused sources off their rate
		// limiter).
		return
	}
	quota, err := collect(ctx)
	if err != nil {
		if ctx.Err() == nil {
			d.logger.Warn("plan quota collection failed; snapshot stops refreshing",
				"collector", name, "error", err)
		}
		return
	}
	if quota == nil {
		// The source answered but carried nothing reportable (e.g. an
		// account with no limit rows): not an error, nothing to store.
		return
	}
	for _, runtimeID := range targets {
		d.recordRuntimePlanQuota(runtimeID, quota)
	}
	d.logger.Debug("plan quota snapshot recorded",
		"collector", name, "runtimes", len(targets), "windows", len(quota.Windows))
}

// planQuotaRuntimeSetLoop takes a baseline observation of a provider whose
// membership grew: at daemon start, when an omp/kimi runtime registers, and
// when a runtime re-joins after leaving. The loop keeps its own record of
// each provider's members — a failed baseline is not retried because an
// unrelated runtime registered, and a re-joined id is observed again even
// when its old cache entry survived the leave.
func (d *Daemon) planQuotaRuntimeSetLoop(ctx context.Context) {
	runtimeSetCh, unsub := d.runtimeSet.Subscribe()
	defer unsub()
	members := map[string]map[string]bool{}
	for {
		for _, provider := range planQuotaProviders {
			ids := d.runtimeIDsForProvider(provider)
			previous := members[provider]
			current := make(map[string]bool, len(ids))
			grew := false
			for _, id := range ids {
				current[id] = true
				if !previous[id] {
					grew = true
				}
			}
			members[provider] = current
			if grew {
				d.planQuotaRequests.notify(provider)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-runtimeSetCh:
		}
	}
}

// runtimeIDsForProvider returns the sorted ids of this daemon's registered
// runtimes whose provider matches one of the given providers.
func (d *Daemon) runtimeIDsForProvider(providers ...string) []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	var ids []string
	for _, ws := range d.workspaces {
		for _, rid := range ws.runtimeIDs {
			rt, ok := d.runtimeIndex[rid]
			if !ok {
				continue
			}
			for _, provider := range providers {
				if rt.Provider == provider {
					ids = append(ids, rid)
					break
				}
			}
		}
	}
	sort.Strings(ids)
	return ids
}

// samePlanQuota reports whether two snapshots carry the same observation:
// every field except the timestamp matches.
func samePlanQuota(a, b *protocol.RuntimePlanQuota) bool {
	if a == nil || b == nil {
		return false
	}
	x, y := *a, *b
	x.ObservedAt, y.ObservedAt = 0, 0
	return reflect.DeepEqual(x, y)
}
