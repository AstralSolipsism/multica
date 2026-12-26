package daemon

import (
	"sync"
	"testing"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestPlanQuotaOlderSampleCannotReplaceNewerObservation(t *testing.T) {
	d := newQuotaLoopTestDaemon()
	newest := &protocol.RuntimePlanQuota{Provider: "kimi", ObservedAt: 200, Status: "ok"}
	d.recordRuntimePlanQuota("rt-kimi", newest)
	d.recordRuntimePlanQuota("rt-kimi", &protocol.RuntimePlanQuota{Provider: "kimi", ObservedAt: 100, Status: "limited"})
	got, _ := d.planQuotaCache.Load("rt-kimi")
	if got.(planQuotaCacheEntry).quota != newest {
		t.Fatal("older sample replaced the live observation")
	}
}

func TestPlanQuotaInvalidObservationCannotReplaceCache(t *testing.T) {
	d := newQuotaLoopTestDaemon()
	good := &protocol.RuntimePlanQuota{Provider: "omp", ObservedAt: 100, Status: "ok"}
	d.recordRuntimePlanQuota("rt-omp", good)
	invalid := &protocol.RuntimePlanQuota{Provider: "omp", ObservedAt: 200, Windows: []protocol.RuntimePlanQuotaWindow{{}}}
	d.recordRuntimePlanQuota("rt-omp", invalid)
	got, _ := d.planQuotaCache.Load("rt-omp")
	if got.(planQuotaCacheEntry).quota != good {
		t.Fatal("invalid observation replaced the last valid quota")
	}
	if invalid.Status != "" {
		t.Fatal("validation mutated the caller's snapshot")
	}
}

func TestPlanQuotaConcurrentObservationsKeepNewest(t *testing.T) {
	d := newQuotaLoopTestDaemon()
	var wg sync.WaitGroup
	for i := int64(1); i <= 100; i++ {
		wg.Add(1)
		go func(at int64) {
			defer wg.Done()
			// Differing content per observation: the newest observation wins
			// the race (identical content is covered by the unchanged-
			// timestamp test).
			used := float64(at)
			window := protocol.RuntimePlanQuotaWindow{Name: "primary", UsedPercent: &used}
			d.recordRuntimePlanQuota("rt-kimi", &protocol.RuntimePlanQuota{
				Provider: "kimi", ObservedAt: at, Status: "ok",
				Windows: []protocol.RuntimePlanQuotaWindow{window},
			})
		}(i)
	}
	wg.Wait()
	got, _ := d.planQuotaCache.Load("rt-kimi")
	if got.(planQuotaCacheEntry).quota.ObservedAt != 100 {
		t.Fatal("newest concurrent observation lost")
	}
}
