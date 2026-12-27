// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimePlanQuotaSchema } from "../api/schemas";
import type { Agent, RuntimePlanQuotaWindow } from "../types";
import {
  evaluatePlanQuota,
  evaluatePlanQuotaPools,
  evaluateRuntimeQuota,
  formatCompactDuration,
  groupQuotaWindows,
  isQuotaCollectionInterrupted,
  parsePlanQuota,
  planQuotaState,
  quotaTone,
  quotaWindowGroup,
  quotaWindowLabel,
  servingAccountPoolProviders,
  windowRemainingPercent,
} from "./plan-quota";

const NOW_SEC = 1_800_000_000; // 2027-01-15T06:40:00Z
const NOW_MS = NOW_SEC * 1000;

afterEach(() => vi.restoreAllMocks());

function makeQuota(overrides: Record<string, unknown> = {}) {
  return {
    provider: "codex",
    status: "ok",
    windows: [
      {
        name: "primary",
        used_percent: 38,
        window_minutes: 300,
        resets_at: NOW_SEC + 3600,
      },
      {
        name: "secondary",
        used_percent: 19,
        window_minutes: 10080,
        resets_at: NOW_SEC + 4 * 24 * 3600,
      },
    ],
    observed_at: NOW_SEC - 60,
    source: "daemon",
    ...overrides,
  };
}

describe("parsePlanQuota", () => {
  it("returns null for missing or non-object payloads", () => {
    expect(parsePlanQuota(null)).toBeNull();
    expect(parsePlanQuota(undefined)).toBeNull();
    expect(parsePlanQuota("quota")).toBeNull();
    expect(parsePlanQuota(42)).toBeNull();
    expect(parsePlanQuota([])).toBeNull();
  });

  it("returns null when top-level fields are malformed", () => {
    expect(parsePlanQuota({ windows: "not-an-array" })).toBeNull();
    expect(parsePlanQuota(makeQuota({ observed_at: "yesterday" }))).toBeNull();
  });

  it("parses a well-formed snapshot, preserving limited status", () => {
    const quota = parsePlanQuota(makeQuota({ status: "limited" }));
    expect(quota).not.toBeNull();
    expect(quota?.status).toBe("limited");
    expect(quota?.provider).toBe("codex");
    expect(quota?.windows).toHaveLength(2);
    expect(quota?.observed_at).toBe(NOW_SEC - 60);
  });

  it("folds an unknown status to ok", () => {
    expect(parsePlanQuota(makeQuota({ status: "throttled" }))?.status).toBe("ok");
  });

  it("drops a single malformed window instead of failing the snapshot", () => {
    const quota = parsePlanQuota(
      makeQuota({
        windows: [
          {
            name: "primary",
            used_percent: 38,
            window_minutes: 300,
            resets_at: NOW_SEC + 3600,
          },
          { name: "broken", used_percent: "high" },
          "garbage",
        ],
      }),
    );
    expect(quota?.windows).toHaveLength(1);
    expect(quota?.windows[0]?.name).toBe("primary");
  });

  it("never throws on exotic input", () => {
    expect(() =>
      parsePlanQuota({ windows: [Symbol.iterator], observed_at: NaN }),
    ).not.toThrow();
  });
});

describe("windowRemainingPercent", () => {
  it("is 100 - used_percent", () => {
    expect(
      windowRemainingPercent({
        name: "primary",
        used_percent: 38,
        window_minutes: 300,
        resets_at: null,
      }),
    ).toBe(62);
  });

  it("is null when the provider reports no percentage", () => {
    expect(
      windowRemainingPercent({
        name: "primary",
        used_percent: null,
        window_minutes: 300,
        resets_at: null,
      }),
    ).toBeNull();
  });
});

describe("collection interruption", () => {
  it("flags an antigravity snapshot after an hour without a poll", () => {
    const quota = parsePlanQuota(makeQuota({ provider: "antigravity", observed_at: NOW_SEC - 3600 }))!;
    expect(isQuotaCollectionInterrupted(quota, NOW_MS)).toBe(false);
    expect(isQuotaCollectionInterrupted(quota, NOW_SEC * 1000 + 3601 * 1000)).toBe(true);
  });

  it.each(["codex", "claude", "custom"])("never flags task-reported %s snapshots", (provider) => {
    // No task means no usage: the last observation stays valid until reset.
    const quota = parsePlanQuota(makeQuota({ provider, observed_at: NOW_SEC - 30 * 86400 }))!;
    expect(isQuotaCollectionInterrupted(quota, NOW_MS)).toBe(false);
  });

  // Event-driven or on-demand: a quiet period means no usage, not a lost
  // collector, however old the observation is.
  it.each(["kimi", "omp", "zenmux", "glm", "deepseek"])("never flags event-driven %s snapshots", (provider) => {
    const quota = parsePlanQuota(makeQuota({ provider, observed_at: NOW_SEC - 7 * 86400 }))!;
    expect(isQuotaCollectionInterrupted(quota, NOW_MS)).toBe(false);
  });

  it.each(["kimi", "antigravity", "omp"])("does not infer %s collector interruption from an official observation", (provider) => {
    const quota = parsePlanQuota(makeQuota({
      provider,
      source: "rate_limits",
      observed_at: NOW_SEC - 2 * 3600,
    }))!;
    expect(isQuotaCollectionInterrupted(quota, NOW_MS)).toBe(false);
  });
});

describe("quotaTone", () => {
  it("is destructive at <=10% remaining", () => {
    expect(quotaTone(10)).toBe("destructive");
    expect(quotaTone(0)).toBe("destructive");
  });

  it("is warning at <=20% remaining, ok otherwise", () => {
    expect(quotaTone(20)).toBe("warning");
    expect(quotaTone(21)).toBe("ok");
    expect(quotaTone(null)).toBe("ok");
  });
});

describe("planQuotaState", () => {
  it("is null when the snapshot is missing, malformed, or windowless", () => {
    expect(planQuotaState(null, NOW_MS)).toBeNull();
    expect(planQuotaState("garbage", NOW_MS)).toBeNull();
    expect(planQuotaState(makeQuota({ windows: [] }), NOW_MS)).toBeNull();
  });

  it("evaluates a usable snapshot", () => {
    expect(planQuotaState(makeQuota(), NOW_MS)?.summary).toEqual({
      limited: false,
      remainingPercent: 62,
      resetsAt: NOW_SEC + 3600,
      tone: "ok",
    });
  });
});

describe("evaluatePlanQuota", () => {
  type Window = {
    name: string;
    used_percent: number | null;
    resets_at: number | null;
    window_minutes?: number | null;
    group?: string | null;
  };
  function evaluate(windows: Window[], overrides: Record<string, unknown> = {}, nowMs = NOW_MS) {
    return evaluatePlanQuota(parsePlanQuota(makeQuota({ windows, ...overrides }))!, nowMs);
  }
  const HOUR = 3600;
  const DAY = 24 * HOUR;

  it("refills a window once its reset has passed", () => {
    const state = evaluate([
      { name: "at", used_percent: 99, resets_at: NOW_SEC },
      { name: "next", used_percent: 99, resets_at: NOW_SEC + 1 },
    ]);
    const [at, next] = state.pools[0]!.windows;
    expect(at).toMatchObject({ remainingPercent: 100, resetsAt: null, resetPassedAt: NOW_SEC, tone: "ok" });
    expect(next).toMatchObject({ remainingPercent: 1, resetsAt: NOW_SEC + 1, resetPassedAt: null });
  });

  it("shows the weekly balance once the five-hour window has reset", () => {
    // Claude on agent-ops-host-149: the 5h reset passed, weekly has 86% left.
    const state = evaluate([
      { name: "five_hour", used_percent: 1, window_minutes: 300, resets_at: NOW_SEC - 60 },
      { name: "seven_day", used_percent: 14, window_minutes: 10080, resets_at: NOW_SEC + 4 * DAY },
    ], { provider: "claude" });
    expect(state.summary).toEqual({
      limited: false,
      remainingPercent: 86,
      resetsAt: NOW_SEC + 4 * DAY,
      tone: "ok",
    });
    expect(state.pools[0]!.windows.some((window) => window.notApplicable)).toBe(false);
  });

  it("binds on the least remaining window, not the soonest reset", () => {
    const state = evaluate([
      { name: "five_hour", used_percent: 1, resets_at: NOW_SEC + 4 * HOUR },
      { name: "seven_day", used_percent: 15, resets_at: NOW_SEC + 4 * DAY },
    ]);
    expect(state.summary).toMatchObject({ remainingPercent: 85, resetsAt: NOW_SEC + 4 * DAY });
  });

  it("lets the later reset win a tie", () => {
    const state = evaluate([
      { name: "five_hour", used_percent: 70, resets_at: NOW_SEC + HOUR },
      { name: "seven_day", used_percent: 70, resets_at: NOW_SEC + 3 * DAY },
    ]);
    expect(state.summary.resetsAt).toBe(NOW_SEC + 3 * DAY);
  });

  it("lets an unknown reset win a tie, since it may come last", () => {
    const state = evaluate([
      { name: "five_hour", used_percent: 70, resets_at: NOW_SEC + HOUR },
      { name: "daily", used_percent: 70, resets_at: null },
    ]);
    expect(state.summary).toMatchObject({ remainingPercent: 30, resetsAt: null });
  });

  it("limits the pool until a used-up weekly resets and sets the five-hour aside", () => {
    const state = evaluate([
      { name: "five_hour", used_percent: 50, resets_at: NOW_SEC + 2 * HOUR },
      { name: "seven_day", used_percent: 100, resets_at: NOW_SEC + 3 * DAY },
    ]);
    const pool = state.pools[0]!;
    expect(pool).toMatchObject({ limited: true, resetsAt: NOW_SEC + 3 * DAY, remainingPercent: null, tone: "destructive" });
    expect(pool.windows.map((window) => [window.name, window.exhausted, window.notApplicable])).toEqual([
      ["five_hour", false, true],
      ["seven_day", true, false],
    ]);
    expect(state.summary).toEqual({ limited: true, remainingPercent: null, resetsAt: NOW_SEC + 3 * DAY, tone: "destructive" });
  });

  it("keeps a window that resets after recovery applicable", () => {
    const state = evaluate([
      { name: "five_hour", used_percent: 100, resets_at: NOW_SEC + 2 * HOUR },
      { name: "seven_day", used_percent: 70, resets_at: NOW_SEC + 4 * DAY },
    ]);
    const pool = state.pools[0]!;
    expect(pool).toMatchObject({ limited: true, resetsAt: NOW_SEC + 2 * HOUR });
    expect(pool.windows[1]).toMatchObject({ notApplicable: false, remainingPercent: 30, tone: "ok" });
  });

  it("waits for the latest used-up window and sets aside the rest that reset by then", () => {
    const state = evaluate([
      { name: "five_hour", used_percent: 100, resets_at: NOW_SEC + HOUR },
      { name: "seven_day", used_percent: 100, resets_at: NOW_SEC + DAY },
      { name: "boundary", used_percent: 10, resets_at: NOW_SEC + DAY },
    ]);
    const pool = state.pools[0]!;
    expect(pool.resetsAt).toBe(NOW_SEC + DAY);
    expect(pool.windows.map((window) => [window.name, window.exhausted, window.notApplicable])).toEqual([
      ["five_hour", true, true],
      ["seven_day", true, false],
      ["boundary", false, true],
    ]);
  });

  it("does not know when a pool recovers if a used-up window has no reset", () => {
    const state = evaluate([
      { name: "seven_day", used_percent: 100, resets_at: null },
      { name: "five_hour", used_percent: 100, resets_at: NOW_SEC + HOUR },
      { name: "daily", used_percent: 40, resets_at: NOW_SEC + 2 * HOUR },
    ]);
    expect(state.pools[0]).toMatchObject({ limited: true, resetsAt: null });
    expect(state.summary).toMatchObject({ limited: true, resetsAt: null });
    // A window without a reset is set aside, used up or not; a known reset
    // cannot be placed before an unknown recovery, so it stays on show.
    expect(state.pools[0]!.windows.map((window) => window.notApplicable)).toEqual([true, false, false]);
  });

  it("counts more than 100% used as used up", () => {
    // Claude retains legitimate overshoot, e.g. a weekly window at 110%.
    const state = evaluate([
      { name: "seven_day", used_percent: 110, resets_at: NOW_SEC + DAY },
      { name: "five_hour", used_percent: 20, resets_at: NOW_SEC + 2 * DAY },
    ], { provider: "claude", status: "limited" });
    expect(state.pools[0]!.windows.map((window) => window.exhausted)).toEqual([true, false]);
    expect(state.summary).toMatchObject({ limited: true, resetsAt: NOW_SEC + DAY });
  });

  it("evaluates independent antigravity pools separately", () => {
    // Live 10-08 shape: the claude_gpt weekly pool is used up and the API
    // disables its 5h bucket; gemini is untouched.
    const state = evaluate([
      { name: "gemini_5h", used_percent: 0, window_minutes: 300, resets_at: null, group: "gemini" },
      { name: "gemini_weekly", used_percent: 0, window_minutes: 10080, resets_at: null, group: "gemini" },
      { name: "claude_gpt_5h", used_percent: 0, window_minutes: 300, resets_at: null, group: "claude_gpt" },
      { name: "claude_gpt_weekly", used_percent: 100, window_minutes: 10080, resets_at: NOW_SEC + 2 * DAY, group: "claude_gpt" },
    ], { provider: "antigravity", status: "limited" });
    expect(state.independentPools).toBe(true);
    const [gemini, claudeGpt] = state.pools;
    expect(gemini).toMatchObject({ group: "gemini", limited: false, remainingPercent: 100, resetsAt: null, tone: "ok" });
    expect(gemini!.windows.every((window) => window.tone === "ok" && !window.notApplicable)).toBe(true);
    expect(claudeGpt).toMatchObject({ group: "claude_gpt", limited: true, resetsAt: NOW_SEC + 2 * DAY });
    expect(claudeGpt!.windows.map((window) => window.notApplicable)).toEqual([true, false]);
    expect(state.summary).toMatchObject({ limited: true, resetsAt: NOW_SEC + 2 * DAY });
  });

  it("lifts a limit once the used-up window has reset", () => {
    const state = evaluate([
      { name: "claude_gpt_weekly", used_percent: 100, resets_at: NOW_SEC - 1, group: "claude_gpt" },
      { name: "claude_gpt_5h", used_percent: 0, resets_at: null, group: "claude_gpt" },
    ], { provider: "antigravity", status: "limited" });
    expect(state.pools[0]).toMatchObject({ limited: false, remainingPercent: 100 });
    expect(state.summary.limited).toBe(false);
  });

  it("attributes a limited snapshot to windows without a percentage", () => {
    const state = evaluate([
      { name: "primary", used_percent: null, resets_at: NOW_SEC + 110 },
      { name: "secondary", used_percent: 60, resets_at: NOW_SEC + 3 * DAY },
    ], { status: "limited" });
    expect(state.pools[0]!.windows.map((window) => window.exhausted)).toEqual([true, false]);
    expect(state.summary).toMatchObject({ limited: true, resetsAt: NOW_SEC + 110 });
  });

  it("limits the whole snapshot when the limit names no window", () => {
    // Claude rejected a request while every window read below 100%.
    const windows = [
      { name: "five_hour", used_percent: 98, resets_at: NOW_SEC + HOUR },
      { name: "seven_day", used_percent: 40, resets_at: NOW_SEC + 3 * DAY },
    ];
    const state = evaluate(windows, { provider: "claude", status: "limited" });
    expect(state.unattributedLimit).toBe(true);
    expect(state.summary).toEqual({ limited: true, remainingPercent: null, resetsAt: null, tone: "destructive" });
    // No window is guessed: each keeps its own balance and color.
    expect(state.pools[0]).toMatchObject({ limited: false, remainingPercent: 2, resetsAt: NOW_SEC + HOUR });
    expect(state.pools[0]!.windows.map((window) => [window.exhausted, window.notApplicable, window.tone])).toEqual([
      [false, false, "destructive"],
      [false, false, "ok"],
    ]);
  });

  it("lifts no unattributed limit when a window resets", () => {
    const windows = [
      { name: "five_hour", used_percent: 98, resets_at: NOW_SEC + HOUR },
      { name: "seven_day", used_percent: 40, resets_at: NOW_SEC + 3 * DAY },
    ];
    const state = evaluate(windows, { provider: "claude", status: "limited" }, (NOW_SEC + HOUR + 1) * 1000);
    expect(state.pools[0]!.windows[0]).toMatchObject({ remainingPercent: 100, resetPassedAt: NOW_SEC + HOUR });
    expect(state.summary).toMatchObject({ limited: true, resetsAt: null });
  });

  it("keeps an unattributed limit whole across independent pools", () => {
    const state = evaluate([
      { name: "gemini_weekly", used_percent: 40, resets_at: NOW_SEC + DAY, group: "gemini" },
      { name: "claude_gpt_weekly", used_percent: 90, resets_at: NOW_SEC + 2 * DAY, group: "claude_gpt" },
    ], { provider: "antigravity", status: "limited" });
    expect(state.independentPools).toBe(false);
    expect(state.pools.map((pool) => pool.limited)).toEqual([false, false]);
    expect(state.summary).toMatchObject({ limited: true, resetsAt: null });
  });

  it("does not limit an ok snapshot without a full window", () => {
    const state = evaluate([{ name: "primary", used_percent: null, resets_at: NOW_SEC + HOUR }]);
    expect(state.unattributedLimit).toBe(false);
    expect(state.summary).toEqual({ limited: false, remainingPercent: null, resetsAt: null, tone: "ok" });
  });

  it("merges model-specific Claude pools into the single summary", () => {
    const state = evaluate([
      { name: "five_hour", used_percent: 10, resets_at: NOW_SEC + HOUR },
      { name: "seven_day", used_percent: 20, resets_at: NOW_SEC + 3 * DAY },
      { name: "seven_day_opus", used_percent: 100, resets_at: NOW_SEC + 2 * DAY, group: "Opus" },
    ], { provider: "claude" });
    expect(state.independentPools).toBe(false);
    expect(state.pools.map((pool) => [pool.group, pool.limited])).toEqual([["Opus", true], [null, false]]);
    expect(state.summary).toMatchObject({ limited: true, resetsAt: NOW_SEC + 2 * DAY });
  });

  it("takes the tightest pool when none is limited", () => {
    const state = evaluate([
      { name: "gemini_weekly", used_percent: 50, resets_at: NOW_SEC + DAY, group: "gemini" },
      { name: "claude_gpt_weekly", used_percent: 85, resets_at: NOW_SEC + 2 * DAY, group: "claude_gpt" },
    ], { provider: "antigravity" });
    expect(state.summary).toEqual({ limited: false, remainingPercent: 15, resetsAt: NOW_SEC + 2 * DAY, tone: "warning" });
  });

  it("reports collector interruption with the observation time", () => {
    const antigravity = evaluatePlanQuota(parsePlanQuota(makeQuota({ provider: "antigravity", observed_at: NOW_SEC - 2 * HOUR }))!, NOW_MS);
    expect(antigravity).toMatchObject({ interrupted: true, observedAt: NOW_SEC - 2 * HOUR, provider: "antigravity" });
    const codex = evaluatePlanQuota(parsePlanQuota(makeQuota({ observed_at: NOW_SEC - 2 * DAY }))!, NOW_MS);
    expect(codex.interrupted).toBe(false);
  });
});

describe("quotaWindowLabel", () => {
  it("maps 300 to hours and 10080 to weekly", () => {
    expect(quotaWindowLabel(300)).toEqual({ unit: "hours", value: 5 });
    expect(quotaWindowLabel(10080)).toEqual({ unit: "weekly" });
  });

  it("falls back to days / hours / minutes for other durations", () => {
    expect(quotaWindowLabel(2880)).toEqual({ unit: "days", value: 2 });
    expect(quotaWindowLabel(120)).toEqual({ unit: "hours", value: 2 });
    expect(quotaWindowLabel(90)).toEqual({ unit: "minutes", value: 90 });
  });

  it("returns null when the window has no duration", () => {
    expect(quotaWindowLabel(null)).toBeNull();
    expect(quotaWindowLabel(0)).toBeNull();
  });
});

describe("formatCompactDuration", () => {
  it("formats hours as XhYYm, dropping zero minutes", () => {
    expect(formatCompactDuration((2 * 3600 + 13 * 60) * 1000)).toBe("2h 13m");
    expect(formatCompactDuration(3600 * 1000)).toBe("1h");
    expect(formatCompactDuration(26 * 3600 * 1000)).toBe("26h");
  });

  it("formats sub-hour durations with explicit units", () => {
    expect(formatCompactDuration(110 * 1000)).toBe("1m 50s");
    expect(formatCompactDuration(30 * 1000)).toBe("30s");
  });

  it("clamps negative and non-finite input to zero", () => {
    expect(formatCompactDuration(-5)).toBe("0s");
    expect(formatCompactDuration(Number.NaN)).toBe("0s");
  });
});

// The antigravity probe reports two quota pools (gemini, claude_gpt), each
// with a 5h and a weekly window — four buckets a flat list would leave
// ambiguous once the short "5h"/"7d" labels repeat.
describe("quota window groups", () => {
  const antigravityWindows: RuntimePlanQuotaWindow[] = [
    { name: "gemini_weekly", used_percent: 50, window_minutes: 10080, resets_at: null, group: "gemini" },
    { name: "gemini_5h", used_percent: 75, window_minutes: 300, resets_at: null, group: "gemini" },
    { name: "claude_gpt_weekly", used_percent: 25, window_minutes: 10080, resets_at: null, group: "claude_gpt" },
    { name: "claude_gpt_5h", used_percent: 50, window_minutes: 300, resets_at: null, group: "claude_gpt" },
  ];
  const geminiWindow = (group: RuntimePlanQuotaWindow["group"]): RuntimePlanQuotaWindow => ({
    name: "gemini_5h",
    used_percent: 75,
    window_minutes: 300,
    resets_at: null,
    group,
  });

  it("keeps the window group through parsePlanQuota", () => {
    const quota = parsePlanQuota(makeQuota({ windows: antigravityWindows }));
    expect(quota?.windows.map((window) => window.group)).toEqual([
      "gemini",
      "gemini",
      "claude_gpt",
      "claude_gpt",
    ]);
  });

  it("normalizes blank groups to null", () => {
    expect(quotaWindowGroup(geminiWindow("  "))).toBeNull();
    expect(quotaWindowGroup(geminiWindow(null))).toBeNull();
    expect(quotaWindowGroup(geminiWindow(undefined))).toBeNull();
    expect(quotaWindowGroup(geminiWindow("gemini"))).toBe("gemini");
  });

  it("groups windows by pool in documented-first order", () => {
    const groups = groupQuotaWindows(antigravityWindows);
    expect(groups.map((entry) => entry.group)).toEqual(["gemini", "claude_gpt"]);
    const [gemini, claudeGpt] = groups;
    expect(gemini?.windows.map((window) => window.name)).toEqual([
      "gemini_weekly",
      "gemini_5h",
    ]);
    expect(claudeGpt?.windows.map((window) => window.name)).toEqual([
      "claude_gpt_weekly",
      "claude_gpt_5h",
    ]);
  });

  it("renders ungrouped reporters as a single trailing unlabeled group", () => {
    const groups = groupQuotaWindows(makeQuota().windows);
    expect(groups).toHaveLength(1);
    expect(groups.map((entry) => entry.group)).toEqual([null]);
  });

  it("keeps unknown pools readable after the documented ones", () => {
    const groups = groupQuotaWindows([
      { name: "codex_weekly", used_percent: 10, window_minutes: 10080, resets_at: null, group: "codex" },
      { name: "gemini_5h", used_percent: 20, window_minutes: 300, resets_at: null, group: "gemini" },
    ]);
    expect(groups.map((entry) => entry.group)).toEqual(["gemini", "codex"]);
  });

  it("trails ungrouped windows after every labeled pool", () => {
    const groups = groupQuotaWindows([
      { name: "legacy_5h", used_percent: 20, window_minutes: 300, resets_at: null, group: null },
      { name: "gemini_5h", used_percent: 20, window_minutes: 300, resets_at: null, group: "gemini" },
    ]);
    expect(groups.map((entry) => entry.group)).toEqual(["gemini", null]);
  });
});

describe("fully replenished windows (OL-141 four-window shape)", () => {
  // Legacy shape from the retired Antigravity collector: one window per pool
  // and period, where a fully replenished window carries no reset time (the
  // rolling "now + period" the API reports would never hold still).
  const fourWindows: RuntimePlanQuotaWindow[] = [
    { name: "gemini_5h", used_percent: 1, window_minutes: 300, resets_at: NOW_SEC + 5 * 3600, group: "gemini" },
    { name: "gemini_weekly", used_percent: 20, window_minutes: 10080, resets_at: NOW_SEC + 3600, group: "gemini" },
    { name: "claude_gpt_5h", used_percent: 0, window_minutes: 300, resets_at: null, group: "claude_gpt" },
    { name: "claude_gpt_weekly", used_percent: 100, window_minutes: 10080, resets_at: NOW_SEC + 3 * 24 * 3600, group: "claude_gpt" },
  ];

  it("groups both pools with 5h and weekly windows side by side", () => {
    const groups = groupQuotaWindows(fourWindows);
    expect(groups.map((entry) => entry.group)).toEqual(["gemini", "claude_gpt"]);
    expect(groups[0]?.windows.map((window) => window.name)).toEqual(["gemini_5h", "gemini_weekly"]);
    expect(groups[1]?.windows.map((window) => window.name)).toEqual(["claude_gpt_5h", "claude_gpt_weekly"]);
  });
});

describe("servingAccountPoolProviders", () => {
  const quotaAgent = (overrides: Partial<Agent> = {}): Agent => ({
    id: "agent-1",
    workspace_id: "workspace-1",
    runtime_id: "runtime-omp",
    runtime_config: {},
    custom_args: [],
    model: "",
    archived_at: null,
    ...overrides,
  }) as Agent;

  it("includes enabled OMP role providers alongside the effective main model", () => {
    const providers = servingAccountPoolProviders([
      quotaAgent({
        model: "zai/glm-5.3",
        custom_args: ["--model", "kimi-code/k2.5"],
        runtime_config: {
          smol_model: "zai/glm-5.3-flash",
          advisor_enabled: true,
          slow_model: "openai-codex/gpt-6-astra",
          execution_mode: "prewalk",
          plan_model: "anthropic/claude-opus-4.7",
          handoff_model: "openai-codex/gpt-6.1-sol",
        },
      }),
    ], "runtime-omp");

    expect([...providers].sort()).toEqual([
      "anthropic",
      "kimi-code",
      "openai-codex",
      "zai",
    ]);
  });

  it("excludes inactive Advisor and standard-mode Plan / Handoff roles", () => {
    const providers = servingAccountPoolProviders([
      quotaAgent({
        runtime_config: {
          smol_model: "zai/glm-5.3-flash",
          advisor_enabled: false,
          slow_model: "openai-codex/gpt-6-astra",
          execution_mode: "standard",
          plan_model: "anthropic/claude-opus-4.7",
          handoff_model: "kimi-code/k2.5",
        },
      }),
    ], "runtime-omp");

    expect([...providers]).toEqual(["zai"]);
  });

  it("supports plan_yolo, equals-style model args, and ignores unrelated agents", () => {
    const providers = servingAccountPoolProviders([
      quotaAgent({
        custom_args: ["--model=openai-codex/gpt-6.1-sol"],
        runtime_config: {
          execution_mode: "plan_yolo",
          plan_model: "anthropic/claude-opus-4.7",
          handoff_model: "kimi-code/k2.5",
        },
      }),
      quotaAgent({ id: "other-runtime", runtime_id: "runtime-other", model: "zai/glm" }),
      quotaAgent({ id: "archived", archived_at: "2026-01-01T00:00:00Z", model: "zai/glm" }),
      quotaAgent({ id: "unprefixed", runtime_config: { smol_model: "glm-5.3" } }),
    ], "runtime-omp");

    expect([...providers].sort()).toEqual(["anthropic", "kimi-code", "openai-codex"]);
  });
});
describe("multi-account provider pools (OMP)", () => {
  const account = (
    label: string,
    status: string,
    used5h: number | null,
    resets5h: number | null = NOW_SEC + 3600,
  ) => ({
    label,
    status,
    windows: [
      {
        name: "5h",
        used_percent: used5h,
        window_minutes: 300,
        resets_at: resets5h,
      },
    ],
    note: null,
  });

  const gatewayQuota = (pools: unknown[]) => ({
    provider: "omp",
    status: "ok",
    windows: [],
    observed_at: NOW_SEC - 60,
    source: "daemon",
    account_pools: pools,
  });

  it("parses pools, preserving counts and redacted labels", () => {
    const state = planQuotaState(
      gatewayQuota([
        {
          id: "kimi-code",
          total_accounts: 3,
          available_accounts: 2,
          disabled_accounts: 0,
          status: "ok",
          resumes_at: null,
          accounts: [account("19*", "exhausted", 100), account("as*", "ok", 15), account("de*", "ok", 5)],
        },
      ]),
      NOW_MS,
    );
    expect(state).not.toBeNull();
    const pools = evaluatePlanQuotaPools(parsePlanQuota(gatewayQuota([
      {
        id: "kimi-code",
        total_accounts: 3,
        available_accounts: 2,
        disabled_accounts: 0,
        status: "ok",
        resumes_at: null,
        accounts: [account("19*", "exhausted", 100), account("as*", "ok", 15), account("de*", "ok", 5)],
      },
    ]))!, NOW_MS);
    expect(pools).not.toBeNull();
    expect(pools!.pools).toHaveLength(1);
    const pool = pools!.pools[0]!;
    expect(pool.id).toBe("kimi-code");
    expect(pool.availableAccounts).toBe(2);
    expect(pool.totalAccounts).toBe(3);
    expect(pool.exhausted).toBe(false);
    expect(pool.tone).toBe("ok");
    expect(pool.windows[0]).toMatchObject({ windowMinutes: 300, remainingPercent: 60, tone: "ok" });
    expect(pool.accounts.map((a) => a.label)).toEqual(["19*", "as*", "de*"]);
  });

  it.each([1, 85])("exposes the tightest aggregate window when 5h used is %s", (used5h) => {
    const accountWithWeekly = account("ze*", "ok", used5h);
    accountWithWeekly.windows.push({
      name: "7d",
      used_percent: 85,
      window_minutes: 10080,
      resets_at: NOW_SEC + 4 * 24 * 3600,
    });
    const quota = parsePlanQuota(gatewayQuota([
      {
        id: "zai",
        total_accounts: 1,
        available_accounts: 1,
        disabled_accounts: 0,
        status: "ok",
        resumes_at: null,
        accounts: [accountWithWeekly],
      },
    ]))!;

    const pool = evaluatePlanQuotaPools(quota, NOW_MS)!.pools[0]!;
    expect(pool.windows.map((window) => window.remainingPercent)).toEqual([100 - used5h, 15]);
    expect(pool.remainingPercent).toBe(15);
  });

  it("normalizes legacy aliases, deduplicates by duration, and preserves custom windows", () => {
    const quota = parsePlanQuota(gatewayQuota([
      {
        id: "kimi-code",
        total_accounts: 1,
        available_accounts: 1,
        disabled_accounts: 0,
        status: "ok",
        resumes_at: null,
        accounts: [{
          label: "19*",
          status: "ok",
          note: null,
          windows: [
            { name: "7d", used_percent: 62, window_minutes: 10080, resets_at: NOW_SEC + 4 * 24 * 3600 },
            { name: "limit_7d", used_percent: 67, window_minutes: null, resets_at: NOW_SEC + 3 * 24 * 3600 },
            { name: "LIMIT-5H", used_percent: 40, window_minutes: null, resets_at: NOW_SEC + 3600 },
            { name: "limit30d", used_percent: 10, window_minutes: null, resets_at: NOW_SEC + 20 * 24 * 3600 },
            { name: "limit_custom", used_percent: 20, window_minutes: null, resets_at: null },
          ],
        }],
      },
    ]))!;

    const pool = evaluatePlanQuotaPools(quota, NOW_MS)!.pools[0]!;
    const expected = [
      { name: "5h", windowMinutes: 300 },
      { name: "7d", windowMinutes: 10080 },
      { name: "30d", windowMinutes: 43200 },
      { name: "limit_custom", windowMinutes: null },
    ];
    expect(pool.accounts[0]!.windows.map(({ name, windowMinutes }) => ({ name, windowMinutes })))
      .toEqual(expected);
    expect(pool.windows.map(({ name, windowMinutes }) => ({ name, windowMinutes }))).toEqual(expected);
    expect(pool.windows.map((window) => window.remainingPercent)).toEqual([60, 33, 90, 80]);
    expect(pool.accounts[0]!.windows[1]!.resetsAt).toBe(NOW_SEC + 3 * 24 * 3600);
  });

  it("retains distinct custom windows, the tightest first reading, and a duplicate's only reset", () => {
    const reset7d = NOW_SEC + 4 * 24 * 3600;
    const quota = parsePlanQuota(gatewayQuota([
      {
        id: "kimi-code",
        total_accounts: 1,
        available_accounts: 1,
        disabled_accounts: 0,
        status: "ok",
        resumes_at: null,
        accounts: [{
          label: "19*",
          status: "ok",
          note: null,
          windows: [
            { name: "limit_custom_a", used_percent: 15, window_minutes: null, resets_at: null },
            { name: "7d", used_percent: 67, window_minutes: 10080, resets_at: null },
            { name: "limit_7d", used_percent: 62, window_minutes: null, resets_at: reset7d },
            { name: "limit_custom_b", used_percent: 25, window_minutes: null, resets_at: null },
          ],
        }],
      },
    ]))!;

    const pool = evaluatePlanQuotaPools(quota, NOW_MS)!.pools[0]!;
    const account = pool.accounts[0]!;
    expect(account.windows.map((window) => window.name)).toEqual([
      "7d",
      "limit_custom_a",
      "limit_custom_b",
    ]);
    expect(pool.windows.map((window) => window.name)).toEqual([
      "7d",
      "limit_custom_a",
      "limit_custom_b",
    ]);
    expect(account.windows[0]).toMatchObject({
      remainingPercent: 33,
      resetsAt: reset7d,
    });
  });

  it("OR health: one exhausted account of three does not exhaust the pool", () => {
    const quota = parsePlanQuota(gatewayQuota([
      {
        id: "kimi-code",
        total_accounts: 3,
        available_accounts: 2,
        disabled_accounts: 0,
        status: "ok",
        resumes_at: null,
        accounts: [account("19*", "exhausted", 100), account("as*", "ok", 85), account("de*", "ok", 100)],
      },
    ]))!;
    const pools = evaluatePlanQuotaPools(quota, NOW_MS)!;
    expect(pools.pools[0]!.exhausted).toBe(false);
    expect(pools.pools[0]!.windows[0]!.remainingPercent).toBe(5);
    expect(pools.exhausted).toBe(false);
    expect(pools.tone).toBe("destructive");
  });

  it("all accounts exhausted: pool is exhausted and resumes at the earliest reset", () => {
    const quota = parsePlanQuota(gatewayQuota([
      {
        id: "kimi-code",
        total_accounts: 2,
        available_accounts: 0,
        disabled_accounts: 0,
        status: "limited",
        resumes_at: NOW_SEC + 4320,
        accounts: [
          account("19*", "exhausted", 100, NOW_SEC + 4320),
          account("as*", "exhausted", 100, NOW_SEC + 90000),
        ],
      },
      {
        id: "anthropic",
        total_accounts: 1,
        available_accounts: 1,
        disabled_accounts: 0,
        status: "ok",
        resumes_at: null,
        accounts: [account("ca*", "ok", 30)],
      },
    ]))!;
    const pools = evaluatePlanQuotaPools(quota, NOW_MS)!;
    expect(pools.pools[0]!.exhausted).toBe(true);
    expect(pools.pools[0]!.remainingPercent).toBeNull();
    expect(pools.pools[0]!.resumesAt).toBe(NOW_SEC + 4320);
    expect(pools.pools[1]!.exhausted).toBe(false);
    // One healthy pool keeps the runtime usable.
    expect(pools.exhausted).toBe(false);
  });

  it("every pool exhausted: runtime resumes at the earliest pool recovery", () => {
    const quota = parsePlanQuota(gatewayQuota([
      {
        id: "kimi-code",
        total_accounts: 1,
        available_accounts: 0,
        disabled_accounts: 0,
        status: "limited",
        resumes_at: NOW_SEC + 3600,
        accounts: [account("19*", "exhausted", 100, NOW_SEC + 3600)],
      },
      {
        id: "zai",
        total_accounts: 1,
        available_accounts: 0,
        disabled_accounts: 0,
        status: "limited",
        resumes_at: NOW_SEC + 7200,
        accounts: [account("ze*", "exhausted", 100, NOW_SEC + 7200)],
      },
    ]))!;
    const pools = evaluatePlanQuotaPools(quota, NOW_MS)!;
    expect(pools.exhausted).toBe(true);
    expect(pools.tone).toBe("destructive");
    expect(pools.resumesAt).toBe(NOW_SEC + 3600);
  });

  it("disabled credentials count toward disabled, not available", () => {
    const quota = parsePlanQuota(gatewayQuota([
      {
        id: "anthropic",
        total_accounts: 2,
        available_accounts: 1,
        disabled_accounts: 1,
        status: "ok",
        resumes_at: null,
        accounts: [
          account("ca*", "ok", 30),
          { label: "di*", status: "disabled", windows: [], note: "oauth refresh failed" },
        ],
      },
    ]))!;
    const pools = evaluatePlanQuotaPools(quota, NOW_MS)!;
    const pool = pools.pools[0]!;
    expect(pool.disabledAccounts).toBe(1);
    expect(pool.availableAccounts).toBe(1);
    expect(pool.exhausted).toBe(false);
    const disabled = pool.accounts.find((a) => a.status === "disabled")!;
    expect(disabled.usable).toBe(false);
    expect(disabled.note).toBe("oauth refresh failed");
  });

  it("drops pools and accounts that fail sanitization", () => {
    const quota = parsePlanQuota(gatewayQuota([
      {
        id: "kimi-code",
        total_accounts: 1,
        available_accounts: 1,
        disabled_accounts: 0,
        status: "ok",
        resumes_at: null,
        accounts: [account("19*", "ok", 15)],
      },
      { id: "", total_accounts: 1, available_accounts: 1, disabled_accounts: 0, status: "ok", resumes_at: null, accounts: [] },
      {
        id: "anthropic",
        total_accounts: 2,
        available_accounts: 1,
        disabled_accounts: 0,
        status: "ok",
        resumes_at: null,
        // An unredacted email label fails the privacy guard.
        accounts: [account("someone@example.com", "ok", 10), account("ca*", "ok", 20)],
      },
    ]))!;
    expect(quota.account_pools).toHaveLength(2);
    expect(quota.account_pools!.map((p) => p.id)).toEqual(["kimi-code", "anthropic"]);
    // The offending account dropped; the healthy sibling survived.
    expect(quota.account_pools![1]!.accounts.map((a) => a.label)).toEqual(["ca*"]);
  });

  it("a passed reset refills the account's window", () => {
    const quota = parsePlanQuota(gatewayQuota([
      {
        id: "kimi-code",
        total_accounts: 1,
        available_accounts: 0,
        disabled_accounts: 0,
        status: "limited",
        resumes_at: null,
        accounts: [account("19*", "exhausted", 100, NOW_SEC - 60)],
      },
    ]))!;
    const pools = evaluatePlanQuotaPools(quota, NOW_MS)!;
    const acc = pools.pools[0]!.accounts[0]!;
    expect(acc.windows[0]!.remainingPercent).toBe(100);
    expect(acc.windows[0]!.resetsAt).toBeNull();
    // The snapshot said exhausted, but its only window refilled: the account
    // recovers with the window (same refill rule as the flat list).
    expect(acc.usable).toBe(true);
  });

  it("evaluates pool-only and flat views with one snapshot parse", () => {
    const raw = gatewayQuota([
      {
        id: "kimi-code",
        total_accounts: 1,
        available_accounts: 1,
        disabled_accounts: 0,
        status: "ok",
        resumes_at: null,
        accounts: [account("19*", "ok", 15)],
      },
    ]);
    const parse = vi.spyOn(RuntimePlanQuotaSchema, "safeParse");

    const evaluation = evaluateRuntimeQuota(raw, NOW_MS);

    expect(parse).toHaveBeenCalledTimes(1);
    expect(evaluation?.state.provider).toBe("omp");
    expect(evaluation?.state.pools).toEqual([]);
    expect(evaluation?.accountPools?.pools[0]?.windows[0]?.remainingPercent).toBe(85);
  });

  it("omp snapshots no longer count as interrupted while the collector is idle", () => {
    const stale = gatewayQuota([
      {
        id: "kimi-code",
        total_accounts: 1,
        available_accounts: 1,
        disabled_accounts: 0,
        status: "ok",
        resumes_at: null,
        accounts: [account("19*", "ok", 15)],
      },
    ]);
    stale.observed_at = NOW_SEC - 2 * 3600;
    const quota = parsePlanQuota(stale)!;
    expect(isQuotaCollectionInterrupted(quota, NOW_MS)).toBe(false);
  });
});

describe("multi-account provider pool edge cases", () => {
  const pool = (accounts: unknown[], overrides: Record<string, unknown> = {}) => ({
    id: "kimi-code",
    total_accounts: accounts.length,
    available_accounts: 0,
    disabled_accounts: 0,
    status: "ok",
    resumes_at: null,
    accounts,
    ...overrides,
  });
  const quotaOf = (pools: unknown[]) =>
    parsePlanQuota({
      provider: "omp",
      status: "ok",
      windows: [],
      observed_at: NOW_SEC - 60,
      source: "daemon",
      account_pools: pools,
    })!;

  it("derives availability from account status and exhausted windows", () => {
    const window = (used: number) => ({
      name: "5h",
      used_percent: used,
      window_minutes: 300,
      resets_at: NOW_SEC + 3600,
    });
    const pools = evaluatePlanQuotaPools(quotaOf([
      pool([
        { label: "19*", status: "reserve", windows: [window(93)], note: null },
        { label: "as*", status: "warning", windows: [window(85)], note: null },
      ]),
      pool([{ label: "fu*", status: "ok", windows: [window(100)], note: null }]),
      pool([{ label: "co*", status: "exhausted", windows: [window(97)], note: null }]),
    ]), NOW_MS)!;

    expect(pools.pools[0]!.availableAccounts).toBe(1);
    expect(pools.pools[0]!.accounts.map((account) => account.usable)).toEqual([false, true]);
    expect(pools.pools[0]!.exhausted).toBe(false);
    expect(pools.pools[1]!.accounts[0]!.status).toBe("exhausted");
    expect(pools.pools[2]!.accounts[0]).toMatchObject({ status: "exhausted", usable: false });
    expect(pools.pools[2]!.exhausted).toBe(true);
  });

  it("recovers a reserve account once the binding window's reset has passed", () => {
    const reserveAccount = (reset5h: number | null, reset7d: number | null) => ({
      label: "19*",
      status: "reserve",
      windows: [
        { name: "5h", used_percent: 30, window_minutes: 300, resets_at: reset5h },
        // The tightest window at observation time (10% left): it decides.
        { name: "7d", used_percent: 90, window_minutes: 10080, resets_at: reset7d },
      ],
      note: null,
    });

    // Both windows have reset: the account is usable again.
    const recovered = evaluatePlanQuotaPools(quotaOf([pool([reserveAccount(NOW_SEC - 120, NOW_SEC - 60)])]), NOW_MS)!;
    expect(recovered.pools[0]!.accounts[0]).toMatchObject({ status: "ok", usable: true });

    // Only the looser 5h window reset: the binding 7d window still holds it.
    const stillBound = evaluatePlanQuotaPools(quotaOf([pool([reserveAccount(NOW_SEC - 120, NOW_SEC + 3600)])]), NOW_MS)!;
    expect(stillBound.pools[0]!.accounts[0]).toMatchObject({ status: "reserve", usable: false });

    // No reset disclosed for the binding window: the snapshot stands.
    const unknown = evaluatePlanQuotaPools(quotaOf([pool([reserveAccount(NOW_SEC - 120, null)])]), NOW_MS)!;
    expect(unknown.pools[0]!.accounts[0]).toMatchObject({ status: "reserve", usable: false });
  });

  it("treats unknown accounts as missing evidence without masking known exhaustion", () => {
    const pools = evaluatePlanQuotaPools(quotaOf([
      pool([{ label: "ze*", status: "unknown", windows: [], note: null }]),
      pool([
        { label: "19*", status: "exhausted", windows: [{ name: "5h", used_percent: 100, window_minutes: 300, resets_at: NOW_SEC + 3600 }], note: null },
        { label: "ze*", status: "unknown", windows: [], note: null },
      ]),
    ]), NOW_MS)!;

    expect(pools.pools[0]!.exhausted).toBe(false);
    expect(pools.pools[0]!.tone).not.toBe("destructive");
    expect(pools.pools[1]!.exhausted).toBe(true);
    expect(pools.exhausted).toBe(false);
    expect(pools.tone).toBe("destructive");
  });

  // Account windows are serial, while accounts recover independently.
  it("pool recovery uses the slowest exhausted window per account", () => {
    const pools = evaluatePlanQuotaPools(quotaOf([
      pool([
        {
          label: "ca*",
          status: "exhausted",
          windows: [
            { name: "5h", used_percent: 30, window_minutes: 300, resets_at: NOW_SEC + 2 * 3600 },
            { name: "7d", used_percent: 100, window_minutes: 10080, resets_at: NOW_SEC + 3 * 24 * 3600 },
          ],
          note: null,
        },
      ]),
    ]), NOW_MS)!;
    const p = pools.pools[0]!;
    expect(p.exhausted).toBe(true);
    // 3 days (the exhausted 7d window), NOT 2 hours (the healthy 5h one).
    expect(p.resumesAt).toBe(NOW_SEC + 3 * 24 * 3600);
  });

  it("recovery ignores healthy windows and uses the earliest account recovery", () => {
    const pools = evaluatePlanQuotaPools(quotaOf([
      pool([
        {
          label: "19*",
          status: "exhausted",
          windows: [
            { name: "5h", used_percent: 100, window_minutes: 300, resets_at: NOW_SEC + 4320 },
            { name: "7d", used_percent: 35, window_minutes: 10080, resets_at: NOW_SEC + 5 * 24 * 3600 },
          ],
          note: null,
        },
        {
          label: "as*",
          status: "exhausted",
          windows: [
            { name: "5h", used_percent: 100, window_minutes: 300, resets_at: NOW_SEC + 7200 },
            { name: "7d", used_percent: 20, window_minutes: 10080, resets_at: NOW_SEC + 6 * 24 * 3600 },
          ],
          note: null,
        },
      ]),
    ]), NOW_MS)!;
    const p = pools.pools[0]!;
    expect(p.exhausted).toBe(true);
    // Account #1's 5h reset, not either healthy 7d reset.
    expect(p.resumesAt).toBe(NOW_SEC + 4320);
    expect(p.resumesAccountIndex).toBe(0);
  });
});
