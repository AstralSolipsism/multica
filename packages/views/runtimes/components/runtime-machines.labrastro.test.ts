// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { AgentRuntime } from "@multica/core/types";
import { buildRuntimeMachines } from "./runtime-machines";

const NOW = new Date("2026-05-17T12:00:00Z").getTime();

function makeRuntime(overrides: Partial<AgentRuntime> = {}): AgentRuntime {
  return {
    id: "runtime-1",
    workspace_id: "ws-1",
    daemon_id: "daemon-1",
    name: "Claude (dev-machine.local)",
    runtime_mode: "local",
    provider: "claude",
    launch_header: "",
    status: "online",
    device_info: "dev-machine.local · claude 1.0.0",
    metadata: { cli_version: "0.3.0" },
    owner_id: "user-1",
    visibility: "private",
    last_seen_at: new Date(NOW - 10_000).toISOString(),
    created_at: "2026-05-17T11:00:00Z",
    updated_at: "2026-05-17T11:00:00Z",
    ...overrides,
  };
}

describe("runtime machine quota chips", () => {
  const NOW_SEC = Math.floor(NOW / 1000);

  function makeQuota(
    overrides: Record<string, unknown> = {},
  ): NonNullable<AgentRuntime["plan_quota"]> {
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
      ],
      observed_at: NOW_SEC - 60,
      source: "daemon",
      ...overrides,
    } as NonNullable<AgentRuntime["plan_quota"]>;
  }

  it("builds one chip per runtime from its tightest constraint", () => {
    const machines = buildRuntimeMachines(
      [
        makeRuntime({
          id: "rt-codex",
          provider: "codex",
          plan_quota: makeQuota({
            windows: [
              { name: "primary", used_percent: 38, window_minutes: 300, resets_at: NOW_SEC + 3600 },
              { name: "secondary", used_percent: 88, window_minutes: 10080, resets_at: NOW_SEC + 86400 },
            ],
          }),
        }),
        makeRuntime({
          id: "rt-claude",
          provider: "claude",
          plan_quota: makeQuota({ provider: "claude", status: "limited" }),
        }),
      ],
      { now: NOW },
    );

    expect(machines[0]?.quotaChips).toEqual([
      {
        key: "rt-claude",
        runtimeId: "rt-claude",
        provider: "claude",
        remainingPercent: null,
        limited: true,
        tone: "destructive",
        interrupted: false,
      },
      {
        key: "rt-codex",
        runtimeId: "rt-codex",
        provider: "codex",
        remainingPercent: 12,
        limited: false,
        tone: "warning",
        interrupted: false,
      },
    ]);
  });

  it("keeps independent pools inside one runtime chip", () => {
    const machines = buildRuntimeMachines(
      [
        makeRuntime({
          id: "rt-agy",
          provider: "antigravity",
          plan_quota: makeQuota({
            provider: "antigravity",
            status: "limited",
            windows: [
              { name: "gemini_5h", used_percent: 0, window_minutes: 300, resets_at: null, group: "gemini" },
              { name: "claude_gpt_5h", used_percent: 0, window_minutes: 300, resets_at: null, group: "claude_gpt" },
              { name: "claude_gpt_weekly", used_percent: 100, window_minutes: 10080, resets_at: NOW_SEC + 86400, group: "claude_gpt" },
            ],
          }),
        }),
      ],
      { now: NOW },
    );

    expect(machines[0]?.quotaChips).toEqual([{
      key: "rt-agy",
      runtimeId: "rt-agy",
      provider: "antigravity",
      remainingPercent: null,
      limited: true,
      tone: "destructive",
      interrupted: false,
    }]);
  });

  it.each(["codex", "claude"])("uses the newest %s balance, preferring official ties", (provider) => {
    const runtime = makeRuntime({ provider, plan_quota: makeQuota({ provider }) });
    for (const age of [59, 60, 61]) {
      const [machine] = buildRuntimeMachines([runtime], { now: NOW, rateLimits: {
        [runtime.id]: {
          plan_type: "", status: "", observed_at: new Date(NOW - age * 1000).toISOString(),
          windows: [{ kind: "session", label: "", used_percent: 15, window_minutes: 300, status: "" }],
        },
      } });
      expect(machine?.quotaChips[0]?.remainingPercent).toBe(age > 60 ? 62 : 85);
    }
  });

  it("keeps official multi-window snapshots current without legacy quota", () => {
    const observedAt = new Date(NOW - 61 * 60 * 1000).toISOString();
    const machines = buildRuntimeMachines(
      [
        makeRuntime({ id: "rt-official-codex", provider: "codex", name: "Codex (dev-machine.local)" }),
        makeRuntime({ id: "rt-official-agy", provider: "antigravity", name: "Antigravity (dev-machine.local)" }),
      ],
      {
        now: NOW,
        rateLimits: {
          "rt-official-codex": {
            plan_type: "",
            observed_at: observedAt,
            status: "",
            windows: [
              { kind: "session", label: "5h", used_percent: 35, window_minutes: 300, resets_at: new Date(NOW + 3600_000).toISOString(), status: "allowed" },
              { kind: "weekly", label: "weekly", used_percent: 20, window_minutes: 10080, resets_at: new Date(NOW + 86400_000).toISOString(), status: "allowed" },
            ],
          },
          "rt-official-agy": {
            plan_type: "",
            observed_at: observedAt,
            status: "",
            windows: [
              { kind: "session", label: "Gemini 2.5 Pro", used_percent: 35, window_minutes: 300, resets_at: new Date(NOW + 3600_000).toISOString(), status: "allowed" },
              { kind: "weekly", label: "Gemini 2.5 Pro", used_percent: 20, window_minutes: 10080, resets_at: new Date(NOW + 86400_000).toISOString(), status: "allowed" },
            ],
          },
        },
      },
    );

    expect(machines[0]?.quotaChips).toHaveLength(2);
    expect(machines[0]?.quotaChips).toEqual(expect.arrayContaining([
      expect.objectContaining({ runtimeId: "rt-official-codex", remainingPercent: 65, interrupted: false }),
      expect.objectContaining({ runtimeId: "rt-official-agy", remainingPercent: 65, interrupted: false }),
    ]));
  });

  it("keeps old, reset and interrupted snapshots, excluding malformed ones", () => {
    const machines = buildRuntimeMachines(
      [
        makeRuntime({
          id: "rt-idle",
          provider: "codex",
          plan_quota: makeQuota({ observed_at: NOW_SEC - 36 * 3600, windows: [
            { name: "primary", used_percent: 59, window_minutes: 10080, resets_at: NOW_SEC + 86400 },
          ] }),
        }),
        makeRuntime({
          id: "rt-malformed",
          provider: "kimi",
          plan_quota: "not-a-snapshot" as unknown as AgentRuntime["plan_quota"],
        }),
        makeRuntime({
          id: "rt-reset",
          provider: "claude",
          plan_quota: makeQuota({
            provider: "claude",
            windows: [
              { name: "five_hour", used_percent: 1, window_minutes: 300, resets_at: NOW_SEC - 5 },
              { name: "seven_day", used_percent: 14, window_minutes: 10080, resets_at: NOW_SEC + 4 * 86400 },
            ],
          }),
        }),
        makeRuntime({
          id: "rt-agy",
          provider: "antigravity",
          plan_quota: makeQuota({ provider: "antigravity", observed_at: NOW_SEC - 2 * 3600 }),
        }),
      ],
      { now: NOW },
    );

    expect(machines[0]?.quotaChips).toHaveLength(3);
    expect(machines[0]?.quotaChips).toEqual(expect.arrayContaining([
      expect.objectContaining({ runtimeId: "rt-idle", interrupted: false, remainingPercent: 41 }),
      expect.objectContaining({ runtimeId: "rt-reset", interrupted: false, remainingPercent: 86 }),
      expect.objectContaining({ runtimeId: "rt-agy", interrupted: true, remainingPercent: 62 }),
    ]));
  });

  it("omits runtimes and account pools without displayable quota content", () => {
    const emptyPoolRuntime = makeRuntime({
      id: "rt-empty-pool",
      provider: "omp",
      plan_quota: makeQuota({
        provider: "omp",
        windows: [],
        account_pools: [{
          id: "kimi-code",
          total_accounts: 1,
          available_accounts: 1,
          disabled_accounts: 0,
          status: "ok",
          resumes_at: null,
          accounts: [{ label: "a", status: "ok", note: null, windows: [] }],
        }],
      }),
    });
    const machines = buildRuntimeMachines([
      makeRuntime({ id: "rt-none", plan_quota: null }),
      emptyPoolRuntime,
    ], { now: NOW });

    expect(machines[0]?.quotaChips).toEqual([]);
  });

  it("leaves chips empty for an offline machine", () => {
    const machines = buildRuntimeMachines(
      [
        makeRuntime({
          status: "offline",
          last_seen_at: new Date(NOW - 10 * 60_000).toISOString(),
          plan_quota: makeQuota(),
        }),
      ],
      { now: NOW },
    );
    expect(machines[0]?.quotaChips).toEqual([]);
  });
});

describe("runtime machine system stats", () => {
  const NOW_SEC = Math.floor(NOW / 1000);

  it("picks the latest sample across the machine's runtimes", () => {
    const machines = buildRuntimeMachines(
      [
        makeRuntime({
          id: "rt-old",
          provider: "codex",
          system_stats: { cpu_percent: 10, memory_percent: 20, captured_at: NOW_SEC - 60, stale: false },
        }),
        makeRuntime({
          id: "rt-new",
          provider: "claude",
          system_stats: { cpu_percent: 42, memory_percent: 68, captured_at: NOW_SEC - 5, stale: false },
        }),
      ],
      { now: NOW },
    );

    expect(machines[0]).toMatchObject({
      cpuPercent: 42,
      memoryPercent: 68,
      systemStatsCapturedAt: NOW_SEC - 5,
      systemStatsStale: false,
    });
  });

  it("propagates the server-computed stale flag and tolerates no data", () => {
    const machines = buildRuntimeMachines(
      [
        makeRuntime({
          id: "rt-stale",
          system_stats: { cpu_percent: 42, memory_percent: null, captured_at: NOW_SEC - 45, stale: true },
        }),
      ],
      { now: NOW },
    );
    expect(machines[0]).toMatchObject({
      cpuPercent: 42,
      memoryPercent: null,
      systemStatsStale: true,
    });

    const empty = buildRuntimeMachines([makeRuntime({ id: "rt-none" })], { now: NOW });
    expect(empty[0]).toMatchObject({
      cpuPercent: null,
      memoryPercent: null,
      systemStatsCapturedAt: null,
      systemStatsStale: false,
    });
  });

  it("advances freshness on the ticking clock when refetches stop arriving", () => {
    const runtime = makeRuntime({
      id: "rt-aging",
      system_stats: { cpu_percent: 42, memory_percent: 68, captured_at: NOW_SEC, stale: false },
    });

    expect(buildRuntimeMachines([runtime], { now: NOW })[0]?.systemStatsStale).toBe(false);
    expect(buildRuntimeMachines([runtime], { now: NOW + 31_000 })[0]?.systemStatsStale).toBe(false);
    expect(buildRuntimeMachines([runtime], { now: NOW + 61_000 })[0]?.systemStatsStale).toBe(true);
  });

  it("ignores malformed samples instead of failing the row", () => {
    const machines = buildRuntimeMachines(
      [
        makeRuntime({
          id: "rt-junk",
          system_stats: "junk" as unknown as AgentRuntime["system_stats"],
        }),
      ],
      { now: NOW },
    );
    expect(machines[0]?.cpuPercent).toBeNull();
  });
});
