// @vitest-environment node

import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { inspirationKeys } from "../api";
import { workspaceWikiChecksKey } from "../projects/wiki-checks-queries";
import type * as WorkspaceStorage from "../platform/workspace-storage";
import { quotaSourceKeys } from "../runtimes/labrastro-quota-queries";
import { runtimeKeys } from "../runtimes/queries";
import type { WSMessage } from "../types/events";
import { COALESCED_REFRESH_WINDOW_MS } from "./coalesced-refresh";
import {
  createLabrastroRealtimeMessageHandler,
  withLabrastroRealtimeRefreshes,
} from "./labrastro-realtime-patches";

vi.mock("../platform/workspace-storage", async (importOriginal) => ({
  ...(await importOriginal<typeof WorkspaceStorage>()),
  getCurrentWsId: () => "ws-a",
}));

function setup() {
  const qc = new QueryClient();
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  const handle = createLabrastroRealtimeMessageHandler(qc, vi.fn(), vi.fn(), vi.fn());
  return { qc, invalidate, handle };
}

it.each([
  { payload: { via: "web" as const, detail: "items", workspace_id: "ws-b" }, target: "ws-b" },
  { payload: { via: "web" as const, detail: "items" }, target: "ws-a" },
])("invalidates the event workspace instead of assuming the open workspace", ({ payload, target }) => {
  const { invalidate, handle } = setup();

  handle({ type: "inspiration:updated", payload } as WSMessage);

  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: inspirationKeys.all(target) });
});

it("coalesces web and chat purpose events for only the item and its workspace lists", async () => {
  vi.useFakeTimers();
  try {
    const { qc, invalidate, handle } = setup();
    const affected = [
      inspirationKeys.item("ws-b", "douyin", "one"),
      [...inspirationKeys.gallery("ws-b"), null, "all", "technique", ""],
      [...inspirationKeys.mount("ws-b"), "concept", ""],
    ];
    const keys = [
      ...affected,
      inspirationKeys.item("ws-b", "douyin", "two"),
      inspirationKeys.item("ws-b", "local", "one"),
      inspirationKeys.status("ws-b"),
      inspirationKeys.review("ws-b"),
      inspirationKeys.item("ws-a", "douyin", "one"),
      inspirationKeys.gallery("ws-a"),
    ];
    for (const key of keys) qc.setQueryData(key, {});
    for (const via of ["web", "chat"] as const) {
      handle({
        type: "inspiration:updated",
        payload: { via, detail: "items/douyin/one/purposes", workspace_id: "ws-b" },
      });
    }
    expect(invalidate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(COALESCED_REFRESH_WINDOW_MS);
    expect(keys.filter((key) => qc.getQueryState(key)?.isInvalidated)).toEqual(affected);
    expect(invalidate).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("suppresses purpose echoes only while the local item write is pending", async () => {
  vi.useFakeTimers();
  const { qc, invalidate, handle } = setup();
  const mutationKey = inspirationKeys.item("ws-b", "douyin", "one");
  qc.setQueryData(mutationKey, {});
  const pending = Promise.withResolvers<void>();
  const write = qc.getMutationCache().build(qc, { mutationKey, mutationFn: () => pending.promise });
  const result = write.execute(undefined);
  const event = {
    type: "inspiration:updated",
    payload: { via: "web", detail: "items/douyin/one/purposes", workspace_id: "ws-b" },
  } as const;
  try {
    handle(event);
    await vi.advanceTimersByTimeAsync(COALESCED_REFRESH_WINDOW_MS);
    expect(invalidate).not.toHaveBeenCalled();

    pending.resolve();
    await result;
    handle(event);
    await vi.advanceTimersByTimeAsync(COALESCED_REFRESH_WINDOW_MS);
    expect(invalidate).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

const lists = [runtimeKeys.list("ws-a"), runtimeKeys.listMine("ws-a")];
const cards = quotaSourceKeys.workspace("ws-a");

it.each([
  { type: "runtime:telemetry_updated", payload: { daemon_id: "d1" }, affected: lists },
  { type: "quota_source:updated", payload: {}, affected: [cards] },
] as const)("coalesces $type only for its workspace queries", async ({ type, payload, affected }) => {
  vi.useFakeTimers();
  try {
    const { qc, invalidate, handle } = setup();
    const keys = [
      ...lists,
      cards,
      runtimeKeys.rateLimitsAll("ws-a"),
      quotaSourceKeys.all(),
      runtimeKeys.list("ws-b"),
      quotaSourceKeys.workspace("ws-b"),
    ];
    for (const key of keys) qc.setQueryData(key, []);

    expect(handle({ type, payload })).toBe(true);
    await vi.advanceTimersByTimeAsync(COALESCED_REFRESH_WINDOW_MS - 1);
    handle({ type, payload });
    expect(invalidate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(keys.filter((key) => qc.getQueryState(key)?.isInvalidated)).toEqual(affected);
    await vi.advanceTimersByTimeAsync(COALESCED_REFRESH_WINDOW_MS);
    expect(invalidate).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("leaves rate limit updates to their dedicated subscription without a runtime prefix refresh", () => {
  const { qc, invalidate, handle } = setup();
  const refreshMap = withLabrastroRealtimeRefreshes(qc, {});

  expect(handle({ type: "runtime:rate_limits_updated", payload: { runtime_id: "rt-1" } })).toBe(false);
  expect(refreshMap.runtime).toBeUndefined();
  expect(invalidate).not.toHaveBeenCalled();
});

it("refreshes active workspace wiki checks on task lifecycle events without skipping upstream handlers", () => {
  const qc = new QueryClient();
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  const scheduled: Array<{ prefix: string; fn: () => void }> = [];
  const handle = createLabrastroRealtimeMessageHandler(
    qc,
    vi.fn(),
    (prefix, fn) => scheduled.push({ prefix, fn }),
    vi.fn(),
  );
  const wikiScheduled = () => scheduled.filter((entry) => entry.prefix === "wiki-checks:ws-a");

  // No active observer: do not schedule unnecessary wiki-checks invalidation.
  expect(handle({ type: "task:completed", payload: { task_id: "t-1" } } as unknown as WSMessage)).toBe(false);
  expect(wikiScheduled()).toHaveLength(0);

  // Active observer mounted: task lifecycle events schedule debounced invalidation.
  const key = workspaceWikiChecksKey("ws-a", "u-1");
  const observer = new QueryObserver(qc, {
    queryKey: key,
    queryFn: async () => ({ items: [] }),
  });
  const unsub = observer.subscribe(() => {});
  try {
    expect(handle({ type: "task:completed", payload: { task_id: "t-1" } } as unknown as WSMessage)).toBe(false);
    expect(handle({ type: "task:failed", payload: { task_id: "t-2" } } as unknown as WSMessage)).toBe(false);
    expect(wikiScheduled()).toHaveLength(2);
    wikiScheduled()[0]?.fn();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: workspaceWikiChecksKey("ws-a") });
  } finally {
    unsub();
  }
});
