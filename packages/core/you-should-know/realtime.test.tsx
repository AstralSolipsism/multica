/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { QueryClient } from "@tanstack/react-query";

import type { IssueTipList } from "../api/labrastro-ysk-schemas";
import { chatKeys } from "../chat/queries";
import { youShouldKnowKeys } from "./queries";
import {
  createLabrastroYskRealtimeUpdater,
  type LabrastroYskRealtimeUpdater,
} from "../realtime/labrastro-realtime-patches";

vi.mock("../platform/workspace-storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/workspace-storage")>()),
  getCurrentWsId: () => "ws-1",
}));

const WS = "ws-1";

function makeTip(id: string, overrides: Partial<IssueTipList["tips"][number]> = {}) {
  return {
    id,
    workspace_id: WS,
    issue_id: "i1",
    issue_identifier: "LAB-1",
    task_id: "r1",
    agent_id: "a1",
    anchor_comment_id: null,
    tag: "you_should_know" as const,
    line: "line",
    title: null,
    explanation: null,
    status: "valid" as const,
    overturned_by_task_id: null,
    overturned_by_comment_id: null,
    overturned_reason: null,
    user_state: null,
    created_at: "",
    updated_at: "",
    ...overrides,
  };
}

function fire(updater: LabrastroYskRealtimeUpdater, type: string, payload: unknown) {
  return updater.handleEvent({ type, payload } as never);
}

describe("createLabrastroYskRealtimeUpdater", () => {
  let qc: QueryClient;
  let updater: LabrastroYskRealtimeUpdater;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    updater = createLabrastroYskRealtimeUpdater(qc);
    qc.setQueryData(youShouldKnowKeys.active(WS), { tips: [makeTip("t1"), makeTip("t2")] });
    qc.setQueryData(youShouldKnowKeys.issue(WS, "i1", "all"), { tips: [makeTip("t1")] });
    qc.setQueryData(youShouldKnowKeys.issue(WS, "i2", "all"), { tips: [makeTip("t9")] });
  });

  afterEach(() => {
    updater.dispose();
    qc.clear();
  });

  it("claims tip events and leaves chat/task events to the generic realtime path", () => {
    expect(fire(updater, "issue_tip:created", { tip: makeTip("t3") })).toBe(true);
    expect(fire(updater, "issue_tip:updated", { tip: makeTip("t3") })).toBe(true);
    expect(fire(updater, "issue_tip_state:changed", { tip_id: "t1", state: "known" })).toBe(true);
    // Chat and task events have their own/prefix handlers downstream.
    expect(fire(updater, "chat:session_updated", { chat_session_id: "s1" })).toBe(false);
    expect(fire(updater, "task:running", {})).toBe(false);
  });

  it("issue_tip:created with an issue_id invalidates only that issue's lists; active debounced", () => {
    vi.useFakeTimers();
    try {
      const spy = vi.spyOn(qc, "invalidateQueries");
      fire(updater, "issue_tip:created", { tip: makeTip("t3", { issue_id: "i1" }) });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: youShouldKnowKeys.issueAnyStatus(WS, "i1") }),
      );
      expect(spy).not.toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: youShouldKnowKeys.active(WS) }),
      );
      vi.advanceTimersByTime(800);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: youShouldKnowKeys.active(WS) }),
      );
      expect(spy).not.toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: youShouldKnowKeys.issueAnyStatus(WS, "i2") }),
      );
      expect(spy).not.toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: youShouldKnowKeys.all(WS) }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("a report's N tip events trigger exactly one active-list invalidation", () => {
    vi.useFakeTimers();
    try {
      const spy = vi.spyOn(qc, "invalidateQueries");
      fire(updater, "issue_tip:created", { tip: makeTip("t3", { issue_id: "i1" }) });
      fire(updater, "issue_tip:created", { tip: makeTip("t4", { issue_id: "i1" }) });
      fire(updater, "issue_tip:created", { tip: makeTip("t5", { issue_id: "i1" }) });
      fire(updater, "issue_tip:updated", { tip: makeTip("t6", { issue_id: "i1" }) });
      fire(updater, "issue_tip:updated", { tip: makeTip("t7", { issue_id: "i1" }) });
      expect(spy).toHaveBeenCalledTimes(5);
      expect(spy).not.toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: youShouldKnowKeys.active(WS) }),
      );
      vi.advanceTimersByTime(800);
      const activeCalls = spy.mock.calls.filter(([predicate]) =>
        JSON.stringify((predicate as { queryKey?: unknown }).queryKey)?.includes("active"),
      );
      expect(activeCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("issue_tip:updated without a usable tip payload invalidates all YSK queries", () => {
    const spy = vi.spyOn(qc, "invalidateQueries");
    fire(updater, "issue_tip:updated", {});
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: youShouldKnowKeys.all(WS) }),
    );
  });

  it("issue_tip_state:changed patches user_state in every cached list", () => {
    fire(updater, "issue_tip_state:changed", {
      workspace_id: WS,
      issue_id: "i1",
      tip_id: "t1",
      user_id: "u1",
      state: "known",
      feedback: "helpful",
      updated_at: "2026-10-11T00:00:00Z",
    });
    const expected = { state: "known", feedback: "helpful" };
    expect(
      qc.getQueryData<IssueTipList>(youShouldKnowKeys.active(WS))?.tips.find((t) => t.id === "t1")?.user_state,
    ).toEqual(expected);
    expect(
      qc.getQueryData<IssueTipList>(youShouldKnowKeys.issue(WS, "i1", "all"))?.tips.find((t) => t.id === "t1")?.user_state,
    ).toEqual(expected);
    expect(
      qc.getQueryData<IssueTipList>(youShouldKnowKeys.active(WS))?.tips.find((t) => t.id === "t2")?.user_state,
    ).toBeNull();
  });

  it("issue_tip_state:changed without state falls back to invalidation", () => {
    const spy = vi.spyOn(qc, "invalidateQueries");
    fire(updater, "issue_tip_state:changed", { tip_id: "t1" });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: youShouldKnowKeys.all(WS) }),
    );
    expect(
      qc.getQueryData<IssueTipList>(youShouldKnowKeys.active(WS))?.tips.find((t) => t.id === "t1")?.user_state,
    ).toBeNull();
  });

  it("task lifecycle events collapse into one debounced active-list invalidation", () => {
    vi.useFakeTimers();
    try {
      const spy = vi.spyOn(qc, "invalidateQueries");
      fire(updater, "task:running", { task_id: "r2" });
      fire(updater, "task:completed", { task_id: "r3" });
      fire(updater, "task:failed", { task_id: "r4" });
      expect(spy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(800);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: youShouldKnowKeys.active(WS) }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconnect invalidates all YSK queries", () => {
    const spy = vi.spyOn(qc, "invalidateQueries");
    updater.invalidateAll();
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: youShouldKnowKeys.all(WS) }),
    );
  });

  it("keeps a side chat's detail entry in step with renames and archiving", () => {
    const detail = {
      id: "s1", workspace_id: WS, agent_id: "a1", creator_id: "u1", title: "LAB-1 · Title",
      status: "active" as const, has_unread: false, created_at: "", updated_at: "",
    };
    qc.setQueryData(chatKeys.session(WS, "s1"), detail);
    fire(updater, "chat:session_updated", { chat_session_id: "s1", title: "Renamed", updated_at: "u2" });
    expect(qc.getQueryData(chatKeys.session(WS, "s1"))).toEqual({
      ...detail, title: "Renamed", updated_at: "u2",
    });
    fire(updater, "chat:session_updated", { chat_session_id: "s1", title: "Renamed", status: "archived" });
    expect(qc.getQueryData(chatKeys.session(WS, "s1"))).toMatchObject({ status: "archived" });
    fire(updater, "chat:session_updated", { chat_session_id: "s2", title: "Other" });
    expect(qc.getQueryData(chatKeys.session(WS, "s2"))).toBeUndefined();

    fire(updater, "chat:session_deleted", { chat_session_id: "s1" });
    expect(qc.getQueryData(chatKeys.session(WS, "s1"))).toBeUndefined();
  });

  it("dispose clears a pending active refresh", () => {
    vi.useFakeTimers();
    try {
      const spy = vi.spyOn(qc, "invalidateQueries");
      fire(updater, "issue_tip:created", { tip: makeTip("t3", { issue_id: "i1" }) });
      updater.dispose();
      vi.advanceTimersByTime(800);
      expect(spy).not.toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: youShouldKnowKeys.active(WS) }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
