/**
 * @vitest-environment jsdom
 */
import type { ComponentType, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import { getIssueSurfaceViewStore, pruneIssueSurfaceViewStates } from "@multica/core/issues/stores/surface-view-store";
import type { AgentTask, Issue, ListIssuesParams, WorkspaceWorkingAgent } from "@multica/core/types";
import { IssueSurface } from "./issue-surface";
import type { IssueSurfaceRenderContext } from "./issue-surface";
import { summaryScopeIssuesForViewMode } from "./labrastro-surface-hooks";
import { statusTableMethodsFromLegacy } from "./status-table-test-api";

const mockWsId = vi.hoisted(() => ({ current: "ws-1" }));
const mockTranslate = vi.hoisted(() => vi.fn(() => "translated"));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => mockWsId.current }));
vi.mock("react-virtuoso", () => ({
  Virtuoso: ({ data, itemContent, components }: {
    data?: unknown[];
    itemContent: (index: number, item: unknown) => ReactNode;
    components?: { Footer?: ComponentType };
  }) => (
    <div data-testid="virtuoso-mock">
      {(data ?? []).map((item, i) => <div key={i}>{itemContent(i, item)}</div>)}
      {components?.Footer ? <components.Footer /> : null}
    </div>
  ),
}));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: () => number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({
      index,
      start: index * estimateSize(),
      end: (index + 1) * estimateSize(),
    })),
    getTotalSize: () => count * estimateSize(),
  }),
}));
const mockAuthUser = { id: "user-1", email: "test@test.com", name: "Test User" };
vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(
    (selector?: (state: unknown) => unknown) => {
      const state = { user: mockAuthUser, isAuthenticated: true };
      return selector ? selector(state) : state;
    },
    { getState: () => ({ user: mockAuthUser, isAuthenticated: true }) },
  ),
  registerAuthStore: vi.fn(),
  createAuthStore: vi.fn(),
}));
vi.mock("../../i18n", () => ({
  useLocale: () => "en",
  useT: () => ({ t: mockTranslate, i18n: { language: "en" } }),
  useTimeAgo: () => () => "now",
}));
vi.mock("../../navigation", () => ({
  useWarmRoute: () => undefined,
  AppLink: ({ children, href, ...props }: React.ComponentProps<"a">) => <a href={href} {...props}>{children}</a>,
  useNavigation: () => ({ push: vi.fn(), pathname: "/" }),
  resolveClickIntent: () => "push",
  useIntentNavigate: () => () => {},
}));
vi.mock("@multica/core/paths", async () => {
  const actual = await vi.importActual<typeof import("@multica/core/paths")>("@multica/core/paths");
  return {
    ...actual,
    useCurrentWorkspace: () => ({ id: "ws-1", name: "Test WS", slug: "test" }),
    useWorkspacePaths: () => actual.paths.workspace("test"),
  };
});

function makeIssue(id: string, title: string, projectId: string): Issue {
  return {
    id,
    workspace_id: "ws-1",
    number: 1,
    identifier: `MUL-${id}`,
    title,
    description: null,
    status: "todo",
    priority: "none",
    assignee_type: null,
    assignee_id: null,
    creator_type: "member",
    creator_id: "user-1",
    parent_issue_id: null,
    project_id: projectId,
    position: 1,
    stage: null,
    start_date: null,
    due_date: null,
    labels: [],
    metadata: {},
    properties: {},
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

function never<T>() {
  return Promise.withResolvers<T>().promise;
}

describe("summaryScopeIssues (OL-193)", () => {
  it("picks the per-view loaded issues", () => {
    const listed = [makeIssue("l1", "Listed", "p")];
    const tabled = [makeIssue("t1", "Tabled", "p")];
    const gantt = [makeIssue("g1", "Gantt", "p")];
    const dagNodes = [{ id: "d1", identifier: "MUL-d1" }];
    const pick = (mode: Parameters<typeof summaryScopeIssuesForViewMode>[0]) =>
      summaryScopeIssuesForViewMode(mode, {
        surfaceIssues: listed,
        tableLoadedIssues: tabled,
        filteredGanttIssues: gantt,
        dagNodes,
      });
    expect(pick("list")).toBe(listed);
    expect(pick("board")).toBe(listed);
    expect(pick("swimlane")).toBe(listed);
    expect(pick("table")).toBe(tabled);
    expect(pick("gantt")).toBe(gantt);
    expect(pick("dag")).toEqual(dagNodes);
    expect(summaryScopeIssuesForViewMode("dag", {
      surfaceIssues: listed,
      tableLoadedIssues: tabled,
      filteredGanttIssues: gantt,
      dagNodes: undefined,
    })).toEqual([]);
  });

  it("feeds the header the table's loaded rows in table mode", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = getIssueSurfaceViewStore("project:ysk-scope");
    store.getState().setViewMode("table");
    const row = makeIssue("t1", "Table-loaded row", "ysk-scope");
    setApiInstance({
      listIssueStatuses: async () => ({ statuses: [], categories: [], total: 0 }),
      listIssues: vi.fn(() => never()),
      listIssueTableRows: async () => ({
        query_fingerprint: "sha256:ysk",
        group_key: null,
        parent_id: null,
        total: 1,
        rows: [{ issue: row, direct_child_count: 0 }],
        branch_total: 1,
        next_cursor: null,
      }),
      listIssueTableFacets: vi.fn(() => never()),
      listProjects: vi.fn(() => never()),
      getAgentTaskSnapshot: vi.fn(() => never<AgentTask[]>()),
      getWorkspaceWorkingAgents: vi.fn(() => never<WorkspaceWorkingAgent[]>()),
      getChildIssueProgress: vi.fn(() => never()),
      listProperties: vi.fn(() => never()),
      listMembers: vi.fn(() => never()),
      listAgents: vi.fn(() => never()),
      listSquads: vi.fn(() => never()),
    } as unknown as ApiClient);
    const contexts: IssueSurfaceRenderContext[] = [];
    render(
      <QueryClientProvider client={qc}>
        <IssueSurface
          scope={{ type: "project", projectId: "ysk-scope" }}
          modes={["table"]}
          renderHeader={(ctx) => {
            contexts.push(ctx);
            return null;
          }}
          renderLoading={() => <div data-testid="surface-loading" />}
          batchToolbar="never"
        />
      </QueryClientProvider>,
    );
    await screen.findByText("MUL-t1");
    const last = contexts[contexts.length - 1]!;
    expect(last.summaryScopeIssues.map((issue) => issue.id)).toEqual(["t1"]);
    expect(last.controller.surfaceIssues).toEqual([]);
    cleanup();
    qc.clear();
    pruneIssueSurfaceViewStates([]);
  });
});

it("fetches one workspace usage batch for many board cards and none for list mode", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ids = Array.from({ length: 20 }, (_, i) => `cost-${i}`);
  const listIssues = vi.fn(async (params?: ListIssuesParams) => {
    const issues = params?.status === "todo" ? ids.map((id) => makeIssue(id, `Cost card ${id}`, "cost-project")) : [];
    return { issues, total: issues.length };
  });
  const listWorkspaceIssueUsage = vi.fn(async () => ids.map((issue_id) => ({
    issue_id,
    model: "test",
    provider: "test",
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd_ticks: 10_000_000_000,
  })));
  const listTasksByIssue = vi.fn();
  const getIssueUsage = vi.fn();
  setApiInstance({
    listIssueStatuses: async () => ({ statuses: [], categories: [], total: 0 }),
    listIssues,
    ...statusTableMethodsFromLegacy(listIssues),
    listWorkspaceIssueUsage,
    listTasksByIssue,
    getIssueUsage,
    listProjects: async () => [],
    getAgentTaskSnapshot: async () => [],
    getChildIssueProgress: async () => [],
    listProperties: async () => ({ properties: [] }),
    listMembers: async () => [],
    listAgents: async () => [],
    listSquads: async () => [],
  } as unknown as ApiClient);
  const store = getIssueSurfaceViewStore("project:cost-project");
  store.getState().setViewMode("board");
  const view = render(<QueryClientProvider client={qc}>
    <IssueSurface scope={{ type: "project", projectId: "cost-project" }} modes={["board", "list"]}
      renderHeader={() => null} batchToolbar="never" />
  </QueryClientProvider>);
  await waitFor(() => expect(screen.getAllByText("$1.00")).toHaveLength(20));
  expect(listWorkspaceIssueUsage).toHaveBeenCalledTimes(1);
  expect(listTasksByIssue).not.toHaveBeenCalled();
  expect(getIssueUsage).not.toHaveBeenCalled();
  act(() => store.getState().setViewMode("list"));
  expect(screen.queryByText("$1.00")).toBeNull();
  expect(listWorkspaceIssueUsage).toHaveBeenCalledTimes(1);
  view.unmount();
  qc.clear();
  pruneIssueSurfaceViewStates([]);
});

describe("workspace usage request gating on a cold cache", () => {
  let qc: QueryClient;
  beforeEach(() => {
    mockWsId.current = "ws-1";
    pruneIssueSurfaceViewStates([]);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  afterEach(() => {
    cleanup();
    qc.clear();
    pruneIssueSurfaceViewStates([]);
  });
  it.each([
    { mode: "list" as const, showCost: true },
    { mode: "board" as const, showCost: false },
  ])("does not fetch when mounted with mode=$mode and cost=$showCost", async ({ mode, showCost }) => {
    const listIssues = vi.fn(async () => ({
      issues: [makeIssue("cold-cost", "Cold cost card", "cold-cost-project")], total: 1,
    }));
    const listWorkspaceIssueUsage = vi.fn(async () => []);
    setApiInstance({
      listIssueStatuses: async () => ({ statuses: [], categories: [], total: 0 }),
      listIssues,
      ...statusTableMethodsFromLegacy(listIssues),
      listWorkspaceIssueUsage,
      listProjects: async () => [],
      getAgentTaskSnapshot: async () => [],
      getChildIssueProgress: async () => [],
      listProperties: async () => ({ properties: [] }),
      listMembers: async () => [],
      listAgents: async () => [],
      listSquads: async () => [],
    } as unknown as ApiClient);
    const store = getIssueSurfaceViewStore("project:cold-cost-project");
    store.getState().setViewMode(mode);
    if (!showCost) store.getState().toggleCardProperty("cost");
    render(<QueryClientProvider client={qc}>
      <IssueSurface scope={{ type: "project", projectId: "cold-cost-project" }} modes={["board", "list"]}
        renderHeader={() => null} batchToolbar="never" />
    </QueryClientProvider>);
    await screen.findAllByText("Cold cost card");
    expect(listWorkspaceIssueUsage).not.toHaveBeenCalled();
    act(() => {
      store.getState().setViewMode("board");
      if (!showCost) store.getState().toggleCardProperty("cost");
    });
    await waitFor(() => expect(listWorkspaceIssueUsage).toHaveBeenCalledTimes(1));
  });
});
