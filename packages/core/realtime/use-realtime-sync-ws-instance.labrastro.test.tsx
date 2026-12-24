/**
 * @vitest-environment jsdom
 */
import { focusManager, QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { WSClient } from "../api/ws-client";
import { issueKeys } from "../issues/queries";
import { IssueGraphSchema, type IssueGraph } from "../api/issue-graph-schemas";
import referenceGraph from "../api/testdata/issue-graph.json";
import { issueGraphOptions } from "../issues/graph";
import { workspaceKeys } from "../workspace/queries";
import { setApiInstance } from "../api";
import type { ApiClient } from "../api/client";
import { getCurrentWsId } from "../platform/workspace-storage";
import { useRealtimeSync, type RealtimeSyncStores } from "./use-realtime-sync";
import { COALESCED_REFRESH_WINDOW_MS } from "./coalesced-refresh";

vi.mock("../platform/workspace-storage", () => ({
  getCurrentWsId: vi.fn(() => "ws-1"),
  getCurrentSlug: () => "test-ws",
  // Draft stores are now loaded transitively (storage-cleanup → register-all-drafts)
  // so their persist wiring must resolve against this mock.
  createWorkspaceAwareStorage: (adapter: unknown) => adapter,
  registerForWorkspaceRehydration: () => {},
}));

vi.mock("../paths", () => ({
  useHasOnboarded: () => true,
  resolvePostAuthDestination: () => "/",
}));

function createMockWs(): WSClient {
  return {
    on: vi.fn(() => () => {}),
    onAny: vi.fn(() => () => {}),
    onReconnect: vi.fn(() => () => {}),
  } as unknown as WSClient;
}

function createStores(): RealtimeSyncStores {
  return {
    authStore: Object.assign(() => ({}), {
      getState: () => ({ user: { id: "u1" } }),
      subscribe: () => () => {},
      setState: () => {},
      destroy: () => {},
    }),
  } as unknown as RealtimeSyncStores;
}

function createWrapper(qc: QueryClient) {
  // Named function (not arrow) so react/display-name lint rule passes —
  // anonymous render-fn components break that rule even in test files.
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

describe("useRealtimeSync — graph snapshot invalidation", () => {
  function setupTaskGraphRefresh(getIssueGraph: (wsId: string, request: unknown, options: { signal: AbortSignal }) => Promise<IssueGraph>) {
    vi.useFakeTimers();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    setApiInstance({ getIssueGraph } as unknown as ApiClient);
    const ws = createMockWs();
    const realtime = renderHook(() => useRealtimeSync(ws, createStores()), { wrapper: createWrapper(qc) });
    const options = issueGraphOptions("ws-1", {
      scope: { kind: "workspace" }, filters: {}, sort: { field: "position", direction: "asc" },
    });
    const before = IssueGraphSchema.parse(referenceGraph);
    qc.setQueryData(options.queryKey, before);
    const observer = new QueryObserver(qc, options);
    const unsubscribe = observer.subscribe(() => {});
    const onAny = vi.mocked(ws.onAny).mock.calls[0]![0];
    return {
      observer,
      emit: (type: string) => onAny({ type, payload: {} } as never),
      unmount: realtime.unmount,
      dispose: () => {
        unsubscribe();
        realtime.unmount();
        qc.clear();
        vi.useRealTimers();
      },
    };
  }

  it.each(["task:completed", "reconnect"])("supersedes the first graph read on %s", async (event) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const before = IssueGraphSchema.parse(referenceGraph);
    const after = { ...before, snapshotId: "after-event" };
    const signals: AbortSignal[] = [];
    let resolveFirst!: (value: IssueGraph) => void;
    const getIssueGraph = vi.fn((_ws: string, _query: unknown, { signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      if (signals.length === 1) return new Promise<IssueGraph>((resolve) => { resolveFirst = resolve; });
      return Promise.resolve(after);
    });
    setApiInstance({ getIssueGraph } as unknown as ApiClient);
    const ws = createMockWs();
    const { unmount } = renderHook(() => useRealtimeSync(ws, createStores()), { wrapper: createWrapper(qc) });
    const observer = new QueryObserver(qc, issueGraphOptions("ws-1", {
      scope: { kind: "workspace" }, filters: {}, sort: { field: "position", direction: "asc" },
    }));
    const unsubscribe = observer.subscribe(() => {});
    try {
      expect(getIssueGraph).toHaveBeenCalledTimes(1);
      if (event === "reconnect") void vi.mocked(ws.onReconnect).mock.calls[0]![0]();
      else vi.mocked(ws.onAny).mock.calls[0]![0]({ type: event, payload: {} } as never);
      // Leave the first snapshot in flight until the actual event handler runs,
      // including the task-prefix debounce. No graph data is pre-seeded.
      await vi.waitFor(() => expect(getIssueGraph).toHaveBeenCalledTimes(2));
      expect(signals[0]!.aborted).toBe(true);
      resolveFirst(before);
      await vi.waitFor(() => expect(observer.getCurrentResult().data?.snapshotId).toBe(after.snapshotId));
    } finally {
      unsubscribe();
      unmount();
      qc.clear();
    }
  });

  it("refreshes committed changes and reconnects without patching topology", async () => {
    vi.useFakeTimers();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ws = createMockWs();
    const { unmount } = renderHook(() => useRealtimeSync(ws, createStores()), {
      wrapper: createWrapper(qc),
    });
    const key = [...issueKeys.graphAll("ws-1"), "reference"];
    const otherKey = [...issueKeys.graphAll("ws-2"), "reference"];
    const snapshot = { snapshotId: "before", nodes: [{ id: "issue-1" }] };
    const onAny = vi.mocked(ws.onAny).mock.calls[0]![0];
    const emit = (event: string, payload: unknown) => {
      const handler = vi.mocked(ws.on).mock.calls.find(([name]) => name === event)?.[1];
      expect(handler).toBeDefined();
      (handler as (payload: unknown) => void)(payload);
    };
    try {
      const changes = [
        // Compound dependency writes also publish issue:updated.
        () => emit("issue:updated", { issue: { id: "issue-1", revision: 9, parent_issue_id: "new-parent", project_id: "new-project" } }),
        () => emit("property:updated", {}),
        () => emit("issue_attachments:changed", { issue_id: "issue-1", issue_revision: 10 }),
        () => emit("comment:created", { comment: { issue_id: "issue-1" }, issue_revision: 11 }),
        ...["project:updated", "issue_status:changed", "member:removed", "task:dispatch", "task:completed"].map(
          (type) => () => { onAny({ type, payload: {} } as never); vi.advanceTimersByTime(100); },
        ),
        () => { void vi.mocked(ws.onReconnect).mock.calls[0]![0](); },
      ];
      for (const [index, change] of changes.entries()) {
        qc.setQueryData(key, snapshot);
        qc.setQueryData(otherKey, snapshot);
        change();
        await vi.advanceTimersByTimeAsync(0);
        expect(qc.getQueryState(key)?.isInvalidated, `graph event ${index}`).toBe(true);
        expect(qc.getQueryData(key)).toBe(snapshot);
        expect(qc.getQueryState(otherKey)?.isInvalidated).toBe(false);
      }
      for (const type of ["task:message", "task:progress", "task:usage", "task:coalesced"]) {
        qc.setQueryData(key, snapshot);
        onAny({ type, payload: {} } as never);
        vi.advanceTimersByTime(100);
        expect(qc.getQueryState(key)?.isInvalidated, type).toBe(false);
      }
    } finally {
      unmount();
      qc.clear();
      vi.useRealTimers();
    }
  });

  it("starts a graph refresh in the first fixed window during a continuous task stream", async () => {
    const after = { ...IssueGraphSchema.parse(referenceGraph), snapshotId: "after-fixed-window" };
    const getIssueGraph = vi.fn((_ws: string, _request: unknown, _options: { signal: AbortSignal }) => Promise.resolve(after));
    const fixture = setupTaskGraphRefresh(getIssueGraph);
    try {
      fixture.emit("task:running");
      await vi.advanceTimersByTimeAsync(50);
      fixture.emit("task:started");
      await vi.advanceTimersByTimeAsync(50);
      expect(getIssueGraph).toHaveBeenCalledTimes(1);
      fixture.emit("task:completed");
      await vi.advanceTimersByTimeAsync(50);
      expect(getIssueGraph).toHaveBeenCalledTimes(1);
    } finally {
      fixture.dispose();
    }
  });

  it("serializes a slow graph read and runs exactly one trailing refresh", async () => {
    let finishSlow!: (value: IssueGraph) => void;
    const signals: AbortSignal[] = [];
    const after = { ...IssueGraphSchema.parse(referenceGraph), snapshotId: "after-trailing" };
    const getIssueGraph = vi.fn((_ws: string, _query: unknown, { signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      if (signals.length === 1) return new Promise<IssueGraph>((resolve) => { finishSlow = resolve; });
      return Promise.resolve(after);
    });
    const fixture = setupTaskGraphRefresh(getIssueGraph);
    try {
      fixture.emit("task:running");
      await vi.advanceTimersByTimeAsync(100);
      expect(getIssueGraph).toHaveBeenCalledTimes(1);
      for (const type of ["task:completed", "task:started", "task:completed"]) {
        fixture.emit(type);
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(getIssueGraph).toHaveBeenCalledTimes(1);
      expect(signals[0]?.aborted).toBe(false);
      finishSlow({ ...after, snapshotId: "slow-finished" });
      await vi.advanceTimersByTimeAsync(100);
      expect(getIssueGraph).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.observer.getCurrentResult().data?.snapshotId).toBe("after-trailing");
    } finally {
      fixture.dispose();
    }
  });

  it("does not schedule a trailing graph refresh after unmounting during a slow read", async () => {
    let finishSlow!: (value: IssueGraph) => void;
    const after = { ...IssueGraphSchema.parse(referenceGraph), snapshotId: "after-unmount" };
    const getIssueGraph = vi.fn(() => new Promise<IssueGraph>((resolve) => { finishSlow = resolve; }));
    const fixture = setupTaskGraphRefresh(getIssueGraph);
    try {
      fixture.emit("task:running");
      await vi.advanceTimersByTimeAsync(100);
      fixture.emit("task:completed");
      fixture.unmount();
      finishSlow(after);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(getIssueGraph).toHaveBeenCalledTimes(1);
    } finally {
      fixture.dispose();
    }
  });
});

it("invalidates card usage only in the active workspace on reconnect", () => {
  const qc = new QueryClient();
  const ws = createMockWs();
  const key = issueKeys.workspaceUsage("ws-1");
  const other = issueKeys.workspaceUsage("ws-other");
  const { unmount } = renderHook(() => useRealtimeSync(ws, createStores()), { wrapper: createWrapper(qc) });
  try {
    qc.setQueryData(key, {});
    qc.setQueryData(other, {});
    void vi.mocked(ws.onReconnect).mock.calls[0]![0]();
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(other)?.isInvalidated).toBe(false);
  } finally { unmount(); qc.clear(); }
});

it("does not invalidate global queries on task progress", () => {
  vi.useFakeTimers();
  vi.mocked(getCurrentWsId).mockReturnValue("ws-1");
  const qc = new QueryClient();
  const ws = createMockWs();
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  const { unmount } = renderHook(() => useRealtimeSync(ws, createStores()), { wrapper: createWrapper(qc) });
  try {
    invalidate.mockClear();
    vi.mocked(ws.onAny).mock.calls[0]![0]({ type: "task:progress", payload: {} } as never);
    vi.advanceTimersByTime(2_000);
    expect(invalidate).not.toHaveBeenCalled();
  } finally { unmount(); qc.clear(); vi.useRealTimers(); }
});

const taskServiceStatusAgent = {
  id: "agent-1",
  workspace_id: "ws-1",
  runtime_id: "runtime-1",
  name: "One",
  description: "Agent one",
  avatar_url: "https://objects.example.test/agent-1.png",
  runtime_mode: "local",
  runtime_config: { example: "raw" },
  visibility: "private",
  status: "working",
  max_concurrent_tasks: 4,
  owner_id: "user-1",
  skills: [],
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  archived_at: null,
  archived_by: null,
};

it.each(["task-service", "reconciliation"])(
  "patches a status-only %s broadcast without invalidating the agent list",
  (shape) => {
    vi.useFakeTimers();
    vi.mocked(getCurrentWsId).mockReturnValue("ws-1");
    const qc = new QueryClient();
    const ws = createMockWs();
    const agentsKey = workspaceKeys.agents("ws-1");
    const detailKey = workspaceKeys.agent("ws-1", "agent-1");
    qc.setQueryData(agentsKey, [{
      id: "agent-1",
      name: "One",
      status: "idle",
      avatar_url: "/api/avatars/signature/agent-1.png",
      runtime_config: { example: "masked" },
      runtime_bound: true,
      skills: [{ id: "skill-1" }],
    }]);
    qc.setQueryData(detailKey, { id: "agent-1", name: "One", status: "idle" });
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    const { unmount } = renderHook(() => useRealtimeSync(ws, createStores()), { wrapper: createWrapper(qc) });
    try {
      invalidate.mockClear();
      vi.mocked(ws.onAny).mock.calls[0]![0]({
        type: "agent:status",
        payload: shape === "task-service"
          ? { agent: taskServiceStatusAgent }
          : { agent_id: "agent-1", status: "working" },
      } as never);
      vi.advanceTimersByTime(100);

      expect(qc.getQueryData(agentsKey)).toEqual([{
        id: "agent-1",
        name: "One",
        status: "working",
        avatar_url: "/api/avatars/signature/agent-1.png",
        runtime_config: { example: "masked" },
        runtime_bound: true,
        skills: [{ id: "skill-1" }],
      }]);
      expect(qc.getQueryData(detailKey)).toEqual({ id: "agent-1", name: "One", status: "working" });
      expect(invalidate).not.toHaveBeenCalledWith({ queryKey: agentsKey });
    } finally { unmount(); qc.clear(); vi.useRealTimers(); }
  },
);

it("keeps the generic refresh for a full agent update that also carries status", async () => {
  vi.useFakeTimers();
  vi.mocked(getCurrentWsId).mockReturnValue("ws-1");
  const qc = new QueryClient();
  const ws = createMockWs();
  const agentsKey = workspaceKeys.agents("ws-1");
  qc.setQueryData(agentsKey, [{ id: "agent-1", name: "Before", status: "idle", runtime_bound: true }]);
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  const { unmount } = renderHook(() => useRealtimeSync(ws, createStores()), { wrapper: createWrapper(qc) });
  try {
    invalidate.mockClear();
    vi.mocked(ws.onAny).mock.calls[0]![0]({
      type: "agent:status",
      payload: { agent: { id: "agent-1", name: "After", status: "working", runtime_bound: true } },
    } as never);
    await vi.advanceTimersByTimeAsync(1000);
    expect(qc.getQueryState(agentsKey)?.isInvalidated).toBe(true);
  } finally { unmount(); qc.clear(); vi.useRealTimers(); }
});

it("coalesces squad status refreshes without refetching static folders", async () => {
  vi.useFakeTimers();
  focusManager.setFocused(true);
  vi.mocked(getCurrentWsId).mockReturnValue("ws-1");
  const qc = new QueryClient();
  const ws = createMockWs();
  const memberStatusKey = workspaceKeys.squadMemberStatus("ws-1", "squad-1");
  const squadsKey = workspaceKeys.squads("ws-1");
  qc.setQueryData(workspaceKeys.agents("ws-1"), [{ id: "agent-1", status: "idle" }]);
  qc.setQueryData(memberStatusKey, []);
  qc.setQueryData(squadsKey, []);
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  const { unmount } = renderHook(() => useRealtimeSync(ws, createStores()), { wrapper: createWrapper(qc) });
  try {
    invalidate.mockClear();
    for (let i = 0; i < 5; i++) {
      vi.mocked(ws.onAny).mock.calls[0]![0]({
        type: "agent:status",
        payload: { agent: { id: "agent-1", status: i % 2 === 0 ? "working" : "idle" } },
      } as never);
    }
    expect(invalidate).not.toHaveBeenCalled();
    // Agent status first debounces for 100ms, then joins the 1s fixed window.
    await vi.advanceTimersByTimeAsync(100 + COALESCED_REFRESH_WINDOW_MS);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(qc.getQueryState(memberStatusKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(squadsKey)?.isInvalidated).toBe(false);
  } finally { unmount(); qc.clear(); focusManager.setFocused(undefined); vi.useRealTimers(); }
});

it("keeps the generic refresh for agent status events without a status patch", async () => {
  vi.useFakeTimers();
  vi.mocked(getCurrentWsId).mockReturnValue("ws-1");
  const qc = new QueryClient();
  const ws = createMockWs();
  const agentsKey = workspaceKeys.agents("ws-1");
  qc.setQueryData(agentsKey, [{ id: "agent-1", status: "idle" }]);
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  const { unmount } = renderHook(() => useRealtimeSync(ws, createStores()), { wrapper: createWrapper(qc) });
  try {
    invalidate.mockClear();
    vi.mocked(ws.onAny).mock.calls[0]![0]({
      type: "agent:status",
      payload: { agent_id: "agent-1", skills: [] },
    } as never);
    await vi.advanceTimersByTimeAsync(1000);
    expect(qc.getQueryState(agentsKey)?.isInvalidated).toBe(true);
  } finally { unmount(); qc.clear(); vi.useRealTimers(); }
});
