/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { replayRealtimeEvent } from "../api/realtime-observer";
import { issueKeys } from "../issues/queries";
import type { WSClient } from "../api/ws-client";
import { clauseBindingKeys, clauseOptions, issueBoundaryCheckOptions, projectKeys, traceabilityOptions } from "../projects/queries";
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
  const bindingsKey = clauseBindingKeys.issue("ws-1", "issue");
  const pickerKey = clauseOptions("ws-1", "project-1", "").queryKey;
  const panelKey = clauseOptions("ws-1", "project-1", "rules").queryKey;
  const otherPanelKey = clauseOptions("ws-1", "project-2", "rules").queryKey;
  const otherBindingsKey = clauseBindingKeys.issue("ws-1", "other");
  qc.setQueryData(bindingsKey, { items: [{ issueProjectId: "project-2", targetProjectId: "project-1" }] });
  qc.setQueryData(otherBindingsKey, { items: [{ issueProjectId: "project-2", targetProjectId: "project-3" }] });
  const pendingKey = projectKeys.engineeringDecisionIssues("ws-1", "project-1");
  const wikiKey = projectKeys.wikiTree("ws-1", "project-1", false);
  const otherProjectConfigKey = projectKeys.engineeringConfig("ws-1", "project-2");
  const otherProjectWikiKey = projectKeys.wikiTree("ws-1", "project-2", false);
  const otherWorkspaceConfigKey = projectKeys.engineeringConfig("ws-2", "project-1");
  const otherWorkspaceWikiKey = projectKeys.wikiTree("ws-2", "project-1", false);
  for (const key of [
    configKey,
    pickerKey,
    panelKey,
    otherPanelKey,
    pendingKey,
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
  expect(qc.getQueryState(pendingKey)?.isInvalidated).toBe(!invalidatesWiki);
  expect(qc.getQueryState(configKey)?.isInvalidated).toBe(!invalidatesWiki);
  expect(qc.getQueryState(bindingsKey)?.isInvalidated).toBe(!invalidatesWiki);
  expect(qc.getQueryState(otherBindingsKey)?.isInvalidated).toBe(false);
  expect(qc.getQueryState(pickerKey)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(panelKey)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(otherPanelKey)?.isInvalidated).toBe(false);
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

it.each([
  // Event, payload, expected queue reads.
  ["comment:created", { comment: { issue_id: "queued", question: {} } }, 1],
  ["comment:updated", { comment: { issue_id: "queued", question: {}, question_answered_at: "2026-12-01" } }, 1],
  ["comment:updated", { comment: { issue_id: "queued", question: {}, question_answered_at: null } }, 1],
  ["comment:updated", { comment: { issue_id: "queued", deleted_at: "2026-12-01" } }, 1],
  ["comment:deleted", { issue_id: "queued", comment_id: "q" }, 1],
  ["comment:created", { comment: { issue_id: "queued" } }, 1],
  ["comment:resolved", { comment: { issue_id: "queued", resolved_at: "2026-12-01" } }, 1],
  ["comment:unresolved", { comment: { issue_id: "queued" } }, 1],
  ["comment:created", { comment: { issue_id: "outside", question: {} } }, 1],
  ["comment:deleted", { issue_id: "outside", comment_id: "other" }, 0],
] as const)("%s scopes queue and timeline refreshes for %j", (type, payload, queueReads) => {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const ws = createMockWs();
  const key = projectKeys.engineeringDecisionIssues("ws-1", "project");
  const other = projectKeys.engineeringDecisionIssues("ws-2", "project");
  const issueId = "comment" in payload ? payload.comment.issue_id : payload.issue_id;
  const pending = { issues: [{ id: "queued" }], total: 1 };
  const listIssues = vi.fn(async () => pending);
  const listTimeline = vi.fn(async () => []);
  qc.setQueryData(other, { issues: [{ id: "outside" }], total: 1 });
  renderHook(() => {
    useRealtimeSync(ws, {} as RealtimeSyncStores);
    useQuery({ queryKey: key, queryFn: listIssues, initialData: pending });
    useQuery({ queryKey: issueKeys.timeline(issueId), queryFn: listTimeline, initialData: [] });
  }, { wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> });

  act(() => { replayRealtimeEvent({ type, payload }); });
  expect(listIssues).toHaveBeenCalledTimes(queueReads);
  expect(listTimeline).not.toHaveBeenCalled();
  expect(qc.getQueryState(other)?.isInvalidated).toBe(false);
});

it.each([
  ["project:updated", { project: { id: "project" } }],
  ["member:added", { member: { user_id: "other" } }],
  ["member:updated", { member: { user_id: "other", role: "admin" } }],
  ["member:removed", { user_id: "other", workspace_id: "ws-1" }],
] as const)("%s refreshes the queues whose decision makers may have changed", (type, payload) => {
  const qc = new QueryClient();
  const ws = createMockWs();
  const stores = { authStore: { getState: () => ({ user: { id: "me" } }) } } as unknown as RealtimeSyncStores;
  const project = projectKeys.engineeringDecisionIssues("ws-1", "project");
  const sibling = projectKeys.engineeringDecisionIssues("ws-1", "sibling");
  const other = projectKeys.engineeringDecisionIssues("ws-2", "project");
  const trace = traceabilityOptions("ws-1", "sibling", "BR-4").queryKey;
  const boundary = issueBoundaryCheckOptions("ws-1", "sibling", "issue").queryKey;
  qc.setQueryData(boundary, {
    status: "passed", head_sha: "head", base_sha: "base", c4_page_slug: "map", c4_revision_number: 1,
    stale_patch: false, stale_model: false, allowed_count: 0, forbidden_count: 0, unknown_count: 0,
    uncovered_count: 0, findings: [], additional_reports: [],
    binding_candidates: [{
      target_project_id: "project", clause_id: "clause", clause_version_id: "version", clause_key: "BR-7",
      page_slug: "rules", section_anchor: "BR-7", revision_number: 1, hits: [],
    }],
  });
  const footer = projectKeys.wikiPage("ws-1", "sibling", "rules", { with: ["related_issues"] });
  for (const key of [project, sibling, other, trace, footer]) qc.setQueryData(key, { issues: [] });
  renderHook(() => useRealtimeSync(ws, stores), {
    wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
  });
  act(() => { replayRealtimeEvent({ type, payload }); });
  expect(qc.getQueryState(project)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(sibling)?.isInvalidated).toBe(type !== "project:updated");
  expect(qc.getQueryData(trace)).toBeUndefined();
  expect(qc.getQueryData(boundary)).toBeUndefined();
  expect(qc.getQueryState(footer)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(other)?.isInvalidated).toBe(false);
});

it("refreshes the open issue's boundary check on entering and leaving review without a PR event", async () => {
  const qc = new QueryClient();
  const ws = createMockWs();
  const { queryKey } = issueBoundaryCheckOptions("ws-1", "project", "issue");
  const otherIssue = issueBoundaryCheckOptions("ws-1", "project", "other").queryKey;
  const otherWorkspace = issueBoundaryCheckOptions("ws-2", "project", "issue").queryKey;
  qc.setQueryData(otherIssue, null);
  qc.setQueryData(otherWorkspace, null);
  const missing = { status: "missing", missing_basis: "comparison" };
  const read = vi.fn().mockResolvedValueOnce(missing).mockResolvedValueOnce(null);
  renderHook(() => {
    useRealtimeSync(ws, {} as RealtimeSyncStores);
    useQuery({ queryKey, queryFn: read, initialData: null, staleTime: Infinity });
  }, { wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> });
  const update = (status: string, status_changed: boolean) => act(async () => {
    replayRealtimeEvent({ type: "issue:updated", payload: {
      issue: { id: "issue", project_id: "project", status }, status_changed,
    } });
  });
  await update("in_progress", false);
  expect(read).not.toHaveBeenCalled();
  await update("in_review", true);
  expect(qc.getQueryData(queryKey)).toEqual(missing);
  await update("in_progress", true);
  expect(qc.getQueryData(queryKey)).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
  expect(qc.getQueryState(otherIssue)?.isInvalidated).toBe(false);
  expect(qc.getQueryState(otherWorkspace)?.isInvalidated).toBe(false);
});
