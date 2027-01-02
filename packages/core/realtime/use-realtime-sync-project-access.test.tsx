/**
 * @vitest-environment jsdom
 */
import { QueryClientProvider, useQuery, type QueryClient } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, setApiInstance } from "../api";
import type { ApiClient } from "../api/client";
import type { WSClient } from "../api/ws-client";
import { useRecentContextStore } from "../chat/recent-context-store";
import { agentTaskSnapshotKeys, agentTasksKeys } from "../agents/queries";
import { wikiAgentKey } from "../projects/wiki-agent-queries";
import { workspaceWikiChecksOptions } from "../projects/wiki-checks-queries";
import { issueKeys } from "../issues/queries";
import { projectDetailOptions, projectKeys } from "../projects/queries";
import { createQueryClient } from "../query-client";
import { useRealtimeSync, type RealtimeSyncStores } from "./use-realtime-sync";

vi.mock("../platform/workspace-storage", () => ({
  getCurrentWsId: () => "ws-1",
  getCurrentSlug: () => "test-ws",
  createWorkspaceAwareStorage: (adapter: unknown) => adapter,
  registerForWorkspaceRehydration: () => {},
}));

vi.mock("../paths", () => ({
  useHasOnboarded: () => true,
  resolvePostAuthDestination: () => "/",
}));

const lost = { id: "p1", title: "Secret" };
const kept = { id: "p2", title: "Other" };
const detailKey = projectKeys.detail("ws-1", "p1");
const listKey = projectKeys.list("ws-1");

let qc: QueryClient;
let handlers: Map<string, (payload: unknown) => void>;
let onAny: (msg: { type: string; payload: unknown }) => void;
let unmount: () => void;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={qc}>{children}</QueryClientProvider>
);
const revoke = () => {
  handlers.get("project:access_revoked")?.({ project_id: "p1" });
  onAny({ type: "project:access_revoked", payload: { project_id: "p1" } });
};

beforeEach(() => {
  vi.useFakeTimers();
  handlers = new Map();
  const ws = {
    on: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    onAny: (handler: typeof onAny) => {
      onAny = handler;
      return () => {};
    },
    onReconnect: () => () => {},
  } as unknown as WSClient;
  const stores = {
    authStore: Object.assign(() => ({}), { getState: () => ({ user: { id: "u1" } }), subscribe: () => () => {} }),
  } as unknown as RealtimeSyncStores;
  qc = createQueryClient();
  qc.setQueryData(detailKey, lost);
  qc.setQueryData(projectKeys.detail("ws-1", "p2"), kept);
  qc.setQueryData(listKey, { projects: [lost, kept], total: 2 });
  unmount = renderHook(() => useRealtimeSync(ws, stores), { wrapper }).unmount;
});

afterEach(() => {
  unmount();
  qc.clear();
  useRecentContextStore.setState({ byWorkspace: {} });
  vi.useRealTimers();
});

it("re-reads everything that was visible through a project when access is revoked", async () => {
  const keys = [listKey, issueKeys.detail("ws-1", "issue-in-p1"), [...issueKeys.all("ws-1"), "list"]];
  keys.slice(1).forEach((key) => qc.setQueryData(key, {}));
  await act(async () => {
    revoke();
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(keys.filter((key) => !qc.getQueryState(key)?.isInvalidated)).toEqual([]);
  unmount();
  expect(handlers.has("project:access_revoked")).toBe(false);
});

it("forgets a revoked project no page has open at once", () => {
  const under = [
    projectKeys.members("ws-1", "p1"),
    projectKeys.activity("ws-1", "p1"),
    [...detailKey, "resources"],
  ];
  under.forEach((key) => qc.setQueryData(key, { secret: true }));
  const { recordVisit } = useRecentContextStore.getState();
  recordVisit("ws-1", { type: "project", id: "p1", label: "Secret" });
  recordVisit("ws-1", { type: "project", id: "p2", label: "Other" });

  // No timers run: nothing here may wait for a request.
  act(revoke);
  expect([detailKey, ...under].filter((key) => qc.getQueryData(key) !== undefined)).toEqual([]);
  expect(qc.getQueryData(listKey)).toEqual({ projects: [kept], total: 1 });
  expect(qc.getQueryData(projectKeys.detail("ws-1", "p2"))).toEqual(kept);
  expect(useRecentContextStore.getState().byWorkspace["ws-1"]?.map((visit) => visit.id)).toEqual(["p2"]);
});

it("does not cache a revoked project again from a read that was already on its way", async () => {
  let answer!: (project: unknown) => void;
  setApiInstance({ getProject: () => new Promise((resolve) => (answer = resolve)) } as unknown as ApiClient);
  const read = qc.fetchQuery({ ...projectDetailOptions("ws-1", "p1"), staleTime: 0 }).catch(() => {});
  await act(async () => {
    revoke();
    answer(lost);
    await read;
  });
  expect(qc.getQueryData(detailKey)).toBeUndefined();
});

it("closes an open project page without going back through its loading state", async () => {
  const getProject = vi.fn(
    () => new Promise((_, reject) => setTimeout(() => reject(new ApiError("project not found", 404, "")), 50)),
  );
  setApiInstance({ getProject } as unknown as ApiClient);
  const states: string[] = [];
  const page = renderHook(
    () => {
      const { data, isLoading } = useQuery({ ...projectDetailOptions("ws-1", "p1"), staleTime: Infinity });
      const state = isLoading ? "loading" : data ? "open" : "not found";
      if (states[states.length - 1] !== state) states.push(state);
    },
    { wrapper },
  );
  act(revoke);
  // In small steps, so that every state in between gets rendered.
  for (let elapsed = 0; elapsed < 2_000; elapsed += 20) await act(() => vi.advanceTimersByTimeAsync(20));
  expect(states).toEqual(["open", "not found"]);
  expect(getProject).toHaveBeenCalledTimes(1);
  page.unmount();
});

it("forgets cached project check sources and answers immediately on revocation", () => {
  const keys = [agentTaskSnapshotKeys.list("ws-1"), [...agentTasksKeys.detail("ws-1", "agent"), "pages"],
    [...wikiAgentKey("ws-1", "p1"), "check", "input"]];
  for (const key of keys) qc.setQueryData(key, { title: "Secret" });
  act(revoke);
  for (const key of keys) expect(qc.getQueryData(key)).toBeUndefined();
});

it("drops revoked projects from workspace wiki checks and cancels in-flight reads", async () => {
  const opts = workspaceWikiChecksOptions("ws-1", "u1");
  const entry = (project_id: string) => ({
    project_id,
    project_title: project_id,
    wiki_agent_id: "a1",
    binding_epoch: 1,
    checkin_enabled: false,
    checkin_interval_seconds: 14400,
    failures: 0,
    needs_attention: false,
    can_manage: false,
  });

  // 1) Empty cache with in-flight read resolving after revocation must not cache p1.
  let resolveInitial!: (value: { items: ReturnType<typeof entry>[] }) => void;
  setApiInstance({
    listWorkspaceWikiChecks: () => new Promise((resolve) => (resolveInitial = resolve)),
  } as unknown as ApiClient);
  const initialRead = qc.fetchQuery({ ...opts, staleTime: 0 }).catch(() => {});
  await act(async () => {
    revoke();
    resolveInitial({ items: [entry("p1"), entry("p2")] });
    await initialRead;
  });
  expect(qc.getQueryData<{ items: { project_id: string }[] }>(opts.queryKey)?.items.map((i) => i.project_id) ?? []).not.toContain("p1");

  // 2) Warm cache with in-flight refetch drops p1 synchronously and keeps p2.
  qc.setQueryData(opts.queryKey, { items: [entry("p1"), entry("p2")] });
  let resolveRefetch!: (value: { items: ReturnType<typeof entry>[] }) => void;
  setApiInstance({
    listWorkspaceWikiChecks: () => new Promise((resolve) => (resolveRefetch = resolve)),
  } as unknown as ApiClient);
  const refetch = qc.fetchQuery({ ...opts, staleTime: 0 }).catch(() => {});
  await act(async () => {
    revoke();
    expect(qc.getQueryData<{ items: { project_id: string }[] }>(opts.queryKey)?.items.map((i) => i.project_id)).toEqual(["p2"]);
    resolveRefetch({ items: [entry("p1"), entry("p2")] });
    await refetch;
  });
  expect(qc.getQueryData<{ items: { project_id: string }[] }>(opts.queryKey)?.items.map((i) => i.project_id)).toEqual(["p2"]);
});
