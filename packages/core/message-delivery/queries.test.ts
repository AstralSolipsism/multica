// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { ApiClient, setApiInstance } from "../api";
import { autopilotKeys } from "../autopilots/queries";
import {
  messageDeliveryKeys,
  runDeliveryBadgesOptions,
  runDeliveriesRefetchInterval,
  RUN_DELIVERIES_SETTLE_MS,
} from "./queries";

const completed_at = "2026-11-08T00:00:00Z";
const settled = Date.parse(completed_at) + RUN_DELIVERIES_SETTLE_MS;
const runs = ["b", "a"].map((id) => ({ id, completed_at, status: "completed" }));
const options = runDeliveryBadgesOptions("ws", "ap", runs);
const row = { id: "d", run_id: "b", status: "sent", total: 4, in_flight: true };
const batch = { deliveries: [row], applied_run_ids: ["a", "b"] };

describe("run history batch", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("settles only when every run and its overflow have settled", () => {
    const done = { status: "success" as const, data: [] };
    expect(runDeliveriesRefetchInterval(runs, done, settled)).toBe(false);
    expect(runDeliveriesRefetchInterval(runs, done, settled - 1)).toBe(30_000);
    for (const status of ["running", "issue_created"]) {
      expect(runDeliveriesRefetchInterval([...runs, { status, completed_at }], done, settled)).toBe(30_000);
    }
    expect(runDeliveriesRefetchInterval([{ status: "failed", completed_at: null }], done, settled)).toBe(30_000);
    expect(runDeliveriesRefetchInterval(runs, { ...done, data: [row] }, settled)).toBe(5_000);
  });

  function transport() {
    setApiInstance(new ApiClient("https://api.example.test"));
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it("excludes old and mismatched responses before grouping", async () => {
    const fetch = transport();
    const client = new QueryClient();
    for (const applied_run_ids of [undefined, ["a"], ["a", "c"]]) {
      fetch.mockResolvedValueOnce(Response.json({ ...batch, applied_run_ids }));
      expect(await client.fetchQuery(options)).toBeNull();
    }
    client.clear();
  });

  it("stops polling after a read-only response", async () => {
    vi.useFakeTimers();
    const fetch = transport().mockResolvedValueOnce(Response.json({}, { status: 403 }));
    const client = new QueryClient();
    const observer = new QueryObserver(client, options);
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(observer.getCurrentResult().error).toMatchObject({ status: 403 });
    expect(fetch).toHaveBeenCalledTimes(1);
    unsubscribe();
    client.clear();
  });

  it("uses one timer, recovers from errors and ignores unrelated autopilot events", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(settled);
    const fetch = transport()
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json(batch))
      .mockImplementation(async () => Response.json({ ...batch, deliveries: [] }));
    const client = new QueryClient();
    const observer = new QueryObserver(client, options);
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().isError).toBe(true);
    expect(fetch.mock.calls[0]?.[0]).toContain("run_ids=a%2Cb");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(observer.getCurrentResult().data?.b?.[0]).toMatchObject(row);
    await vi.advanceTimersByTimeAsync(5_000);
    await client.invalidateQueries({ queryKey: autopilotKeys.all("ws") });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(3);
    await client.invalidateQueries({ queryKey: messageDeliveryKeys.badges("ws", "ap") });
    expect(fetch).toHaveBeenCalledTimes(4);
    unsubscribe();
    client.clear();
  });
});
