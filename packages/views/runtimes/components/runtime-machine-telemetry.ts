import {
  evaluatePlanQuotaPools,
  isQuotaCollectionInterrupted,
  isSystemStatsStale,
  parsePlanQuota,
  pickMachineSystemStats,
  planQuotaState,
  type QuotaTone,
} from "@multica/core/runtimes";
import type { AgentRuntime } from "@multica/core/types";
import { accountPoolHasQuotaContent } from "./account-pool-filter";

/** One quota pill on the machine row per Runtime. Provider and model pools
 *  render inside that Runtime's pill rather than becoming separate subjects. */
export interface MachineQuotaChip {
  key: string;
  runtimeId: string;
  provider: string;
  remainingPercent: number | null;
  limited: boolean;
  tone: QuotaTone;
  /** The collector stopped: the last balance stays, uncolored and flagged. */
  interrupted: boolean;
}

export function runtimeMachineTelemetry(
  runtimes: AgentRuntime[],
  now: number,
  online: boolean,
) {
  const quotaChips = online ? machineQuotaChips(runtimes, now) : [];
  const systemStats = pickMachineSystemStats(runtimes);
  return {
    quotaChips,
    cpuPercent: systemStats?.cpu_percent ?? null,
    memoryPercent: systemStats?.memory_percent ?? null,
    systemStatsCapturedAt: systemStats?.captured_at ?? null,
    // The sample's own age advances the server's flag on the page's clock.
    systemStatsStale:
      systemStats != null && isSystemStatsStale(systemStats, now),
  };
}

// Quota pills for an online machine: at most one per Runtime with displayable
// quota content. Provider and model pools stay nested inside that Runtime's
// pill and hover card. Interrupted collections keep their last balance.
function machineQuotaChips(
  runtimes: AgentRuntime[],
  now: number,
): MachineQuotaChip[] {
  const chips: MachineQuotaChip[] = [];
  for (const runtime of runtimes) {
    const quota = runtime.provider === "omp" || runtime.plan_quota?.provider === "omp"
      ? parsePlanQuota(runtime.plan_quota)
      : null;
    const accountPools = quota ? evaluatePlanQuotaPools(quota, now) : null;
    if (quota && accountPools) {
      if (!accountPools.pools.some(accountPoolHasQuotaContent)) continue;
      chips.push({
        key: runtime.id,
        runtimeId: runtime.id,
        provider: quota.provider || runtime.provider,
        remainingPercent: null,
        limited: accountPools.exhausted,
        tone: accountPools.tone,
        interrupted: isQuotaCollectionInterrupted(quota, now),
      });
      continue;
    }
    const state = planQuotaState(runtime.plan_quota, now);
    if (!state) continue;
    chips.push({
      key: runtime.id,
      runtimeId: runtime.id,
      provider: state.provider || runtime.provider,
      remainingPercent: state.summary.remainingPercent,
      limited: state.summary.limited,
      tone: state.summary.tone,
      interrupted: state.interrupted,
    });
  }
  return chips;
}
