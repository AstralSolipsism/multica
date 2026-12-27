/**
 * @vitest-environment jsdom
 */
import { EngineeringIssuesContext } from "@multica/core/projects/queries";
import { useEngineeringGanttIssues } from "../components/engineering-milestone-filter";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import { getIssueSurfaceViewStore, pruneIssueSurfaceViewStates } from "@multica/core/issues/stores/surface-view-store";
import { ViewStoreProvider } from "@multica/core/issues/stores/view-store-context";
import type { AgentTask, Issue, ListIssuesResponse } from "@multica/core/types";
import { useIssueSurfaceController } from "./use-issue-surface-controller";
import { statusTableMethodsFromLegacy } from "./status-table-test-api";

const updateIssueMutate = vi.hoisted(() => vi.fn());
const batchUpdateMutateAsync = vi.hoisted(() => vi.fn());
const batchDeleteMutateAsync = vi.hoisted(() => vi.fn());
const openModal = vi.hoisted(() => vi.fn());
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) => selector({ user: { id: "user-1" } }),
}));
vi.mock("@multica/core/issues/mutations", () => ({
  useUpdateIssue: () => ({ mutate: updateIssueMutate, isPending: false }),
  useBatchUpdateIssues: () => ({ mutateAsync: batchUpdateMutateAsync, isPending: false }),
  useBatchDeleteIssues: () => ({ mutateAsync: batchDeleteMutateAsync, isPending: false }),
}));
vi.mock("@multica/core/modals", () => ({ useModalStore: { getState: () => ({ open: openModal }) } }));
vi.mock("../../i18n", () => ({ useT: () => ({ t: () => "translated" }) }));

function makeWrapper(qc: QueryClient, surfaceKey = "project:p1") {
  const store = getIssueSurfaceViewStore(surfaceKey);
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}><ViewStoreProvider store={store}>{children}</ViewStoreProvider></QueryClientProvider>;
  };
}

function never<T>() {
  return Promise.withResolvers<T>().promise;
}

describe("useIssueSurfaceController dag mode", () => {
  let qc: QueryClient;
  let listIssueTableRows: Mock;
  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const listIssues = vi.fn(() => never<ListIssuesResponse>());
    const tableMethods = statusTableMethodsFromLegacy(listIssues);
    listIssueTableRows = vi.fn(tableMethods.listIssueTableRows);
    setApiInstance({
      listIssueStatuses: async () => ({ statuses: [], categories: [], total: 0 }),
      listIssues,
      ...tableMethods,
      listIssueTableRows,
      listIssueTableFacets: vi.fn(tableMethods.listIssueTableFacets),
      listProjects: vi.fn(() => never()),
      getAgentTaskSnapshot: vi.fn(() => never<AgentTask[]>()),
      getWorkspaceWorkingAgents: vi.fn(async () => []),
      listIssueUnread: vi.fn(async () => []),
      getChildIssueProgress: vi.fn(() => never()),
      listAgents: vi.fn(async () => []),
      listInvolvedSquadIds: vi.fn(async () => []),
      listSubscribedIssueIds: vi.fn(() => never<string[]>()),
    } as unknown as ApiClient);
    pruneIssueSurfaceViewStates([]);
    updateIssueMutate.mockClear();
    openModal.mockClear();
    batchUpdateMutateAsync.mockResolvedValue(undefined);
    batchDeleteMutateAsync.mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    qc.clear();
    pruneIssueSurfaceViewStates([]);
    vi.restoreAllMocks();
  });

  const graphFixture = {
    schemaVersion: 1 as const,
    snapshotId: "snap-1",
    topologyId: "topo-1",
    capturedAt: "2026-09-10T00:00:00Z",
    complete: true as const,
    scope: { type: "project" as const, projectId: "p1" },
    focusIssueId: null,
    matchedCount: 1,
    contextCount: 0,
    nodes: [{
      id: "g1",
      identifier: "P1-1",
      title: "Graph task",
      status: "todo",
      statusCategory: "todo",
      revision: 1,
      parentIssueId: null,
      hasRestrictedParent: false,
      projectId: "p1",
      stage: 1,
      priority: "none",
      assignee: null,
      role: "match" as const,
      runSummary: {
        queued: 0,
        dispatched: 0,
        running: 0,
        waitingLocalDirectory: 0,
        capturedAt: "2026-09-10T00:00:00Z",
      },
      dependencySummary: {
        visibleUnsatisfiedCount: 0,
        hasRestrictedBlockers: false,
        dependencyVersion: "v-g1",
      },
    }],
    edges: [],
    projects: [{ id: "p1", title: "Project One" }],
    hasRestrictedContext: false,
  };

  it("review F3: the controller never rewrites the open line when agents scope excludes a member-assigned child", async () => {
    const graph = {
      ...graphFixture,
      scope: { type: "workspace" as const, projectId: null },
      nodes: [{
        ...graphFixture.nodes[0],
        id: "feature",
        assignee: { type: "agent", id: "agent-1" },
      }],
    };
    const getIssueGraph = vi.fn(async () => graph);
    setApiInstance({
      listIssueStatuses: async () => ({ statuses: [], categories: [], total: 0 }),
      getIssueGraph,
      listProjects: vi.fn(() => never()),
      getAgentTaskSnapshot: vi.fn(() => never()),
      getWorkspaceWorkingAgents: vi.fn(async () => []),
      getChildIssueProgress: vi.fn(() => never()),
    } as unknown as ApiClient);
    const store = getIssueSurfaceViewStore("workspace:agents");
    store.getState().setViewMode("dag");
    store.getState().enterDagLine("feature");
    const { result } = renderHook(() => useIssueSurfaceController({
      scope: { type: "workspace", actorKind: "agents" }, modes: ["dag"],
    }), { wrapper: makeWrapper(qc, "workspace:agents") });
    await waitFor(() => expect(result.current.dagGraph.data).toBeTruthy());
    expect(result.current.tableQuerySpec.scope).toEqual({ kind: "workspace", assignee_types: ["agent", "squad"] });
    expect(result.current.hasActiveFilters).toBe(false);
    expect(store.getState().dagLineId).toBe("feature");
  });

  it("review round 4 F3: the controller never rewrites the open line when project scope cannot prove a cross-project child disappeared", async () => {
    const graph = { ...graphFixture, nodes: [{ ...graphFixture.nodes[0], id: "feature" }] };
    const getIssueGraph = vi.fn(async () => graph);
    setApiInstance({
      listIssueStatuses: async () => ({ statuses: [], categories: [], total: 0 }),
      getIssueGraph,
      listProjects: vi.fn(() => never()),
      getAgentTaskSnapshot: vi.fn(() => never()),
      getWorkspaceWorkingAgents: vi.fn(async () => []),
      getChildIssueProgress: vi.fn(() => never()),
    } as unknown as ApiClient);
    const store = getIssueSurfaceViewStore("project:p1");
    store.getState().setViewMode("dag");
    store.getState().enterDagLine("feature");
    const { result } = renderHook(() => useIssueSurfaceController({
      scope: { type: "project", projectId: "p1" }, modes: ["dag"],
    }), { wrapper: makeWrapper(qc, "project:p1") });
    await waitFor(() => expect(result.current.dagGraph.data).toBeTruthy());
    expect(result.current.tableQuerySpec.scope).toEqual({ kind: "project", project_id: "p1" });
    expect(result.current.hasActiveFilters).toBe(false);
    expect(store.getState().dagLineId).toBe("feature");
  });

  it("keeps table and Gantt membership aligned for numbered and unbound milestones", () => {
    const store = getIssueSurfaceViewStore("project:p1");
    const Wrapper = makeWrapper(qc);
    const config = {
      engineering: { workspaceId: "ws-1", projectId: "p1", currentStage: 2, enabled: true, stages: [], modeSummary: "", deciderMemberIds: [] },
      issueMilestones: { a: 2 },
    };
    const issues = [{ id: "a" }, { id: "b" }] as Issue[];
    const { result } = renderHook(() => ({
      table: useIssueSurfaceController({ scope: { type: "project", projectId: "p1" }, modes: ["list"] }).tableQuerySpec,
      gantt: useEngineeringGanttIssues(issues),
    }), { wrapper: ({ children }) => <Wrapper><EngineeringIssuesContext.Provider value={config}>{children}</EngineeringIssuesContext.Provider></Wrapper> });
    for (const [milestone, id] of [[2, "a"], [0, "b"]] as const) {
      act(() => store.setState({ engineeringMilestone: milestone }));
      expect(result.current.table.filters.milestone).toBe(milestone);
      expect(result.current.gantt.map((issue) => issue.id)).toEqual([id]);
    }
    act(() => store.getState().clearFilters());
    expect(result.current.table.filters.milestone).toBeUndefined();
    expect(result.current.gantt).toEqual(issues);
  });

  it("keeps the graph query off in list-shaped modes", async () => {
    const store = getIssueSurfaceViewStore("project:p1");
    act(() => store.getState().setViewMode("list"));
    const { result } = renderHook(() => useIssueSurfaceController({
      scope: { type: "project", projectId: "p1" }, modes: ["board", "list", "swimlane", "dag"],
    }), { wrapper: makeWrapper(qc, "project:p1") });
    await waitFor(() => expect(listIssueTableRows).toHaveBeenCalled());
    expect(result.current.viewMode).toBe("list");
    expect(result.current.allowDag).toBe(true);
    expect(result.current.dagGraph.isPending).toBe(false);
    expect(result.current.dagGraph.data).toBeUndefined();
  });

  it("loads the complete graph in dag mode and skips list branches", async () => {
    const getIssueGraph = vi.fn(async () => graphFixture);
    setApiInstance({
      listIssueStatuses: async () => ({ statuses: [], categories: [], total: 0 }),
      getIssueGraph,
      listProjects: vi.fn(() => never()),
      getAgentTaskSnapshot: vi.fn(() => never()),
      getWorkspaceWorkingAgents: vi.fn(async () => []),
      getChildIssueProgress: vi.fn(() => never()),
    } as unknown as ApiClient);
    const store = getIssueSurfaceViewStore("project:p1");
    act(() => store.getState().setViewMode("dag"));
    const { result } = renderHook(() => useIssueSurfaceController({
      scope: { type: "project", projectId: "p1" }, modes: ["board", "list", "swimlane", "dag"],
    }), { wrapper: makeWrapper(qc, "project:p1") });
    await waitFor(() => expect(result.current.dagGraph.data).toBeTruthy());
    expect(result.current.viewMode).toBe("dag");
    expect(getIssueGraph).toHaveBeenCalledOnce();
    const [wsId, request] = getIssueGraph.mock.calls[0] as unknown as [string, { query: { scope: { kind: string; project_id?: string } } }];
    expect(wsId).toBe("ws-1");
    expect(request.query.scope).toEqual({ kind: "project", project_id: "p1" });
    expect(listIssueTableRows).not.toHaveBeenCalled();
    expect(result.current.isEmpty).toBe(false);
    expect(result.current.facetCountsExact).toBe(false);
    expect(result.current.isRefreshing).toBe(false);
    const refresh = Promise.withResolvers<typeof graphFixture>();
    getIssueGraph.mockImplementationOnce(() => refresh.promise);
    act(() => result.current.dagGraph.refetch());
    await waitFor(() => expect(result.current.isRefreshing).toBe(true));
    expect(result.current.dagGraph.isPending).toBe(false);
    act(() => refresh.resolve(graphFixture));
    await waitFor(() => expect(result.current.isRefreshing).toBe(false));
  });

  it("falls back when the surface never opted into dag", async () => {
    const store = getIssueSurfaceViewStore("project:p1");
    act(() => store.getState().setViewMode("dag"));
    const { result } = renderHook(() => useIssueSurfaceController({
      scope: { type: "project", projectId: "p1" }, modes: ["board", "list", "swimlane"],
    }), { wrapper: makeWrapper(qc, "project:p1") });
    await waitFor(() => expect(result.current.viewMode).toBe("board"));
    expect(result.current.allowDag).toBe(false);
    expect(result.current.dagGraph.data).toBeUndefined();
    expect(result.current.dagGraph.isPending).toBe(false);
  });

  it("never constructs the graph request on a my-scope surface", async () => {
    const store = getIssueSurfaceViewStore("my:user-1:assigned");
    act(() => store.getState().setViewMode("dag"));
    const { result } = renderHook(() => useIssueSurfaceController({
      scope: { type: "my", relation: "assigned", userId: "user-1" }, modes: ["dag"],
    }), { wrapper: makeWrapper(qc, "my:user-1:assigned") });
    expect(result.current.allowDag).toBe(false);
    expect(result.current.dagGraph.data).toBeUndefined();
  });
});
