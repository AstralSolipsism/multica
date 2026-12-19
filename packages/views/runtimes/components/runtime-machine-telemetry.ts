import {
  evaluateRuntimeQuota,
  isSystemStatsStale,
  pickMachineSystemStats,
  type QuotaTone,
  type RuntimeQuotaEvaluation,
} from "@multica/core/runtimes";
import type {
  AgentRuntime,
  RuntimePlanQuota,
  RuntimeRateLimits,
} from "@multica/core/types";
import { accountPoolHasQuotaContent } from "./account-pool-filter";

export type RuntimeRateLimitsById = Readonly<Record<string, RuntimeRateLimits>>;

// Official snapshots retain the producer's observation time even when an
// unchanged result is not uploaded again. Adapt them once per provider so the
// machine chip, row hover and detail card share the existing quota renderer.
const officialQuotaCache = new WeakMap<
  RuntimeRateLimits,
  Map<string, RuntimePlanQuota | null>
>();

function officialPlanQuota(
  snapshot: RuntimeRateLimits | null | undefined,
  provider: string,
): RuntimePlanQuota | null {
  if (!snapshot) return null;
  let cache = officialQuotaCache.get(snapshot);
  if (!cache) {
    cache = new Map();
    officialQuotaCache.set(snapshot, cache);
  }
  if (cache.has(provider)) return cache.get(provider)!;
  const observedAt = Date.parse(snapshot.observed_at);
  if (!Number.isFinite(observedAt)) {
    cache.set(provider, null);
    return null;
  }
  const quota: RuntimePlanQuota = {
    provider,
    status: snapshot.status === "rejected" ||
      snapshot.windows.some((window) => window.status === "rejected")
      ? "limited"
      : "ok",
    source: "rate_limits",
    observed_at: Math.floor(observedAt / 1000),
    windows: snapshot.windows.map((window) => {
      const label = window.label?.trim() ?? "";
      const normalized = label.toLowerCase();
      let group: string | null = null;
      if (provider === "antigravity") {
        group = normalized.includes("gemini")
          ? "gemini"
          : normalized.includes("claude") || normalized.includes("gpt")
            ? "claude_gpt"
            : label.split(" · ", 1)[0]?.trim() || null;
      } else if (provider === "claude") {
        if (window.kind === "weekly_opus") group = "Opus";
        if (window.kind === "weekly_sonnet") group = "Sonnet";
      }
      const reset = window.resets_at ? Date.parse(window.resets_at) : NaN;
      return {
        name: label || window.kind,
        group,
        used_percent: window.status === "rejected" ? 100 : (window.used_percent ?? null),
        window_minutes: window.window_minutes > 0 ? window.window_minutes : null,
        resets_at: Number.isFinite(reset) ? Math.floor(reset / 1000) : null,
      };
    }),
  };
  cache.set(provider, quota);
  return quota;
}

export function evaluateRuntimeQuotaSnapshot(
  runtime: AgentRuntime,
  now: number,
  rateLimits?: RuntimeRateLimits | null,
): RuntimeQuotaEvaluation | null {
  const collected = evaluateRuntimeQuota(runtime.plan_quota, now);
  const official = officialPlanQuota(rateLimits, runtime.provider);
  if (!official || (collected && collected.state.observedAt > official.observed_at)) {
    return collected;
  }
  return evaluateRuntimeQuota(official, now) ?? collected;
}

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
  rateLimits?: RuntimeRateLimitsById,
) {
  const quotaChips = online ? machineQuotaChips(runtimes, now, rateLimits) : [];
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
  rateLimits?: RuntimeRateLimitsById,
): MachineQuotaChip[] {
  const chips: MachineQuotaChip[] = [];
  for (const runtime of runtimes) {
    const evaluation = evaluateRuntimeQuotaSnapshot(
      runtime,
      now,
      rateLimits?.[runtime.id],
    );
    if (!evaluation) continue;
    const isOmp = runtime.provider === "omp" || runtime.plan_quota?.provider === "omp";
    const accountPools = isOmp ? evaluation.accountPools : null;
    if (accountPools) {
      if (!accountPools.pools.some(accountPoolHasQuotaContent)) continue;
      chips.push({
        key: runtime.id,
        runtimeId: runtime.id,
        provider: evaluation.state.provider || runtime.provider,
        remainingPercent: null,
        limited: accountPools.exhausted,
        tone: accountPools.tone,
        interrupted: evaluation.state.interrupted,
      });
      continue;
    }
    const state = evaluation.state;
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
