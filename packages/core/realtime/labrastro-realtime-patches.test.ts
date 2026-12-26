// @vitest-environment node

import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { inspirationKeys } from "../api";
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
