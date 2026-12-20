/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { WSClient } from "../api/ws-client";
import { projectKeys } from "../projects/queries";
import type { WSEventType } from "../types/events";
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createMockWs(): WSClient {
  return {
    on: vi.fn(() => () => {}),
    onAny: vi.fn(() => () => {}),
    onReconnect: vi.fn(() => () => {}),
  } as unknown as WSClient;
}

it.each<{ type: WSEventType; invalidatesWiki: boolean }>([
  { type: "project_engineering:updated", invalidatesWiki: false },
  { type: "project_baseline:changed", invalidatesWiki: true },
])("$type invalidates only the affected project's engineering queries", ({ type, invalidatesWiki }) => {
  const qc = new QueryClient();
  const ws = createMockWs();
  const stores = {
    authStore: { getState: () => ({ user: { id: "user-1" } }) },
  } as unknown as RealtimeSyncStores;
  const configKey = projectKeys.engineeringConfig("ws-1", "project-1");
  const wikiKey = projectKeys.wikiTree("ws-1", "project-1", false);
  const otherProjectConfigKey = projectKeys.engineeringConfig("ws-1", "project-2");
  const otherProjectWikiKey = projectKeys.wikiTree("ws-1", "project-2", false);
  const otherWorkspaceConfigKey = projectKeys.engineeringConfig("ws-2", "project-1");
  const otherWorkspaceWikiKey = projectKeys.wikiTree("ws-2", "project-1", false);
  for (const key of [
    configKey,
    wikiKey,
    otherProjectConfigKey,
    otherProjectWikiKey,
    otherWorkspaceConfigKey,
    otherWorkspaceWikiKey,
  ]) {
    qc.setQueryData(key, null);
  }
  renderHook(() => useRealtimeSync(ws, stores), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    ),
  });
  const handler = vi.mocked(ws.on).mock.calls.find(([event]) => event === type)?.[1];
  expect(handler).toBeDefined();

  act(() => {
    (handler as (payload: unknown) => void)({
      project_id: "project-1",
      ...(type === "project_baseline:changed"
        ? { page_id: "00000000-0000-4000-8000-000000000001", slug: "overview", change: "content", revision_number: 3 }
        : {}),
    });
  });

  // Baseline changes leave the configuration-only read alone.
  expect(qc.getQueryState(configKey)?.isInvalidated).toBe(!invalidatesWiki);
  // Page writes refresh the whole wiki subtree for the affected project only.
  expect(qc.getQueryState(wikiKey)?.isInvalidated).toBe(invalidatesWiki);
  expect(qc.getQueryState(otherProjectConfigKey)?.isInvalidated).toBe(false);
  expect(qc.getQueryState(otherProjectWikiKey)?.isInvalidated).toBe(false);
  expect(qc.getQueryState(otherWorkspaceConfigKey)?.isInvalidated).toBe(false);
  expect(qc.getQueryState(otherWorkspaceWikiKey)?.isInvalidated).toBe(false);
  qc.clear();
});

it("project_baseline_comment:changed refreshes the affected page, thread and graph signals", () => {
  const qc = new QueryClient();
  const ws = createMockWs();
  const stores = {
    authStore: { getState: () => ({ user: { id: "user-1" } }) },
  } as unknown as RealtimeSyncStores;
  const wikiKey = projectKeys.wikiTree("ws-1", "project-1", false);
  const pageKey = projectKeys.wikiPageAll("ws-1", "project-1", "overview");
  const otherProjectKey = projectKeys.wikiTree("ws-1", "project-2", false);
  const otherWorkspaceKey = projectKeys.wikiTree("ws-2", "project-1", false);
  const graphKey = projectKeys.wikiGraph("ws-1", "project-1");
  const otherProjectGraphKey = projectKeys.wikiGraph("ws-1", "project-2");
  const pageId = "00000000-0000-4000-8000-000000000001";
  const threadsKey = projectKeys.wikiThreads("ws-1", "project-1", pageId);
  const threadKey = projectKeys.wikiThread("ws-1", "project-1", "thread-1");
  const otherThreadKey = projectKeys.wikiThread("ws-1", "project-1", "thread-2");
  const otherPageKey = projectKeys.wikiThreads("ws-1", "project-1", "page-2");
  for (const key of [wikiKey, otherProjectKey, otherWorkspaceKey, graphKey, otherProjectGraphKey, threadsKey, threadKey, otherThreadKey, otherPageKey]) qc.setQueryData(key, null);
  qc.setQueryData(pageKey, { page: { id: pageId } });
  renderHook(() => useRealtimeSync(ws, stores), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    ),
  });
  const handler = vi.mocked(ws.on).mock.calls.find(([event]) => event === "project_baseline_comment:changed")?.[1];
  expect(handler).toBeDefined();

  act(() => {
    (handler as (payload: unknown) => void)({
      project_id: "project-1", page_id: "00000000-0000-4000-8000-000000000001", thread_id: "thread-1",
    });
  });

  expect(qc.getQueryState(wikiKey)?.isInvalidated).toBe(false);
  expect(qc.getQueryState(threadsKey)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(threadKey)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(otherThreadKey)?.isInvalidated).toBe(false);
  expect(qc.getQueryState(otherPageKey)?.isInvalidated).toBe(false);
  expect(qc.getQueryState(pageKey)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(graphKey)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(otherProjectGraphKey)?.isInvalidated).toBe(false);
  expect(qc.getQueryState(otherProjectKey)?.isInvalidated).toBe(false);
  expect(qc.getQueryState(otherWorkspaceKey)?.isInvalidated).toBe(false);
  qc.clear();
});

it("reconnect refreshes engineering reads that project-wide invalidation no longer reaches", async () => {
  const qc = new QueryClient();
  const ws = createMockWs();
  const stores = {
    authStore: { getState: () => ({ user: { id: "user-1" } }) },
  } as unknown as RealtimeSyncStores;
  const keys = [
    projectKeys.engineeringConfig("ws-1", "project-1"),
    projectKeys.engineeringConfig("ws-1", "project-2"),
    projectKeys.wikiTree("ws-1", "project-1", false),
  ];
  const otherWorkspaceKey = projectKeys.engineeringConfig("ws-2", "project-1");
  for (const key of [...keys, otherWorkspaceKey]) qc.setQueryData(key, null);
  renderHook(() => useRealtimeSync(ws, stores), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    ),
  });
  const reconnect = vi.mocked(ws.onReconnect).mock.calls[0]?.[0] as (() => Promise<void>) | undefined;
  expect(reconnect).toBeDefined();

  await act(async () => { await reconnect!(); });

  for (const key of keys) expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(otherWorkspaceKey)?.isInvalidated).toBe(false);
  qc.clear();
});

it.each(["comment:created", "comment:updated"] as const)("%s refreshes pending questions in the current workspace", (type) => {
  const qc = new QueryClient();
  const ws = createMockWs();
  const key = projectKeys.engineeringDecisionIssues("ws-1", "project");
  const other = projectKeys.engineeringDecisionIssues("ws-2", "project");
  qc.setQueryData(key, null);
  qc.setQueryData(other, null);
  renderHook(() => useRealtimeSync(ws, {} as RealtimeSyncStores), {
    wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
  });
  const handler = vi.mocked(ws.on).mock.calls.find(([event]) => event === type)![1];
  handler({ comment: { issue_id: "issue", question: {} } });
  expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(other)?.isInvalidated).toBe(false);
  qc.clear();
});
