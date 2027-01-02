import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { getIssueSurfaceViewStore, issueKeys, issueListOptions, ViewStoreProvider } from "@multica/core/issues";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { issueScopeKey } from "@multica/core/issues/surface/scope";
import { issueViewContainerKey, issueViewListOptions, savedViewItemId, useActiveIssueViewStore } from "@multica/core/issue-views";
import { IssueViewSchema } from "@multica/core/api/schemas";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance, ApiError } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import { projectKeys, projectWikiPageOptions, WIKI_PAGE_READ_OPTIONS } from "@multica/core/projects/queries";
import { useModalStore } from "@multica/core/modals";
import type { Project } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { useProjectTabStore } from "@multica/core/projects/tab-store";
import { EngineeringDecisions } from "./engineering-decisions";
import { ProjectDetail } from "./project-detail";
import { ProjectLeadPicker } from "./project-lead-picker";
import { waitForEngineeringPreloads } from "./project-engineering-entry";
import { WikiMaintainer } from "./wiki/engineering-wiki-maintainer";
import { readSavedWorkbenchExpanded, saveWorkbenchExpanded, saveWorkbenchTab } from "./workbench-storage";

const mocks = vi.hoisted(() => ({
  role: "owner",
  boardContent: null as React.ReactNode,
  defaultLayout: undefined as Record<string, number> | undefined,
  onLayoutChanged: vi.fn(),
  engineering: null as null | { engineering?: {
    enabled?: boolean;
    currentStage: number;
    modeSummary: string;
    deciderMemberIds: string[];
    stages: { stage: number; title: string; goal: string }[];
  } },
  issueSurfaceModes: [] as string[],
  dagGraphEnabledCalls: [] as boolean[],
  dagGraphNodes: [] as { title: string; id: string; projectId: string; stage: number | null; status: string; statusCategory: string; parentIssueId: string | null }[],
  copyText: vi.fn(), copyTextAndHtml: vi.fn(), deleteProject: vi.fn(), getProject: vi.fn(),
  getProjectMembers: vi.fn(), getProjectSubscription: vi.fn(), setProjectSubscription: vi.fn(),
  updateProjectEngineering: vi.fn(), getProjectEngineeringConfig: vi.fn(),
  getWikiAgent: vi.fn(), getProjectWikiTree: vi.fn(), getProjectEngineeringPending: vi.fn(), toastError: vi.fn(),
  getShareableUrl: vi.fn((path: string) => `https://app.example${path}`),
  push: vi.fn(), replace: vi.fn(), recordVisit: vi.fn(),
}));
vi.mock("@multica/ui/lib/clipboard", () => ({ copyText: mocks.copyText, copyTextAndHtml: mocks.copyTextAndHtml }));
vi.mock("../../workflows/project-workflow-sheet", () => ({ ProjectWorkflowMenuItem: () => null, ProjectWorkflowSheet: () => null }));
vi.mock("../../workflows/project-workflow-row", () => ({ ProjectWorkflowControl: () => null }));
vi.mock("@multica/core/pins", () => ({
  pinListOptions: () => ({ queryKey: ["pins"], queryFn: async () => [] }),
  useCreatePin: () => ({ mutate: vi.fn() }), useDeletePin: () => ({ mutate: vi.fn() }),
}));
vi.mock("@multica/core/workspace/queries", () => ({
  workspaceListOptions: () => ({ queryKey: ["workspaces"], queryFn: async () => [{ id: "workspace-1" }] }),
  memberListOptions: () => ({ queryKey: ["members"], queryFn: async () => [{ user_id: "user-1", name: "User One", role: mocks.role }] }),
  agentListOptions: () => ({ queryKey: ["agents"], queryFn: async () => [] }),
  squadListOptions: () => ({ queryKey: ["squads"], queryFn: async () => [] }),
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace-1" }));
vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) => selector({ user: { id: "user-1" } }),
}));
vi.mock("@multica/core/chat", () => ({
  useRecentContextStore: (selector: (state: { recordVisit: typeof mocks.recordVisit }) => unknown) => selector({ recordVisit: mocks.recordVisit }),
}));
vi.mock("@multica/core/issues/dag/use-dag-data", () => ({
  useDagGraph: (_wsId: string, _spec: unknown, enabled: boolean) => {
    mocks.dagGraphEnabledCalls.push(enabled);
    return { data: { nodes: mocks.dagGraphNodes }, isLoading: false, isError: false, refetch: vi.fn() };
  },
}));
vi.mock("@multica/core/workspace/hooks", () => ({ useActorName: () => ({ getActorName: () => "User One", isActorLoading: () => false }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: mocks.toastError } }));
vi.mock("react-resizable-panels", () => ({
  useDefaultLayout: () => ({ defaultLayout: mocks.defaultLayout, onLayoutChanged: mocks.onLayoutChanged }),
  usePanelRef: () => React.useRef({ isCollapsed: () => false, expand: vi.fn(), collapse: vi.fn() }),
}));
vi.mock("@multica/ui/hooks/use-mobile", () => ({
  useIsCompact: () => false,
  useIsMobile: () => false,
  useMobileBreakpoint: () => false,
}));
vi.mock("@multica/ui/components/common/emoji-picker", () => ({ EmojiPicker: () => null }));
vi.mock("@multica/ui/components/ui/resizable", () => ({
  ResizablePanelGroup: ({
    children,
    onLayoutChanged,
  }: {
    children: React.ReactNode;
    onLayoutChanged?: (layout: Record<string, number>) => void;
  }) => {
    const panels = React.Children.toArray(children).filter(
      (child): child is React.ReactElement<{ id?: string }> => React.isValidElement(child) && typeof (child.props as { id?: string }).id === "string",
    );
    const panelKey = panels.map((panel) => panel.props.id).join(",");
    const prevKeyRef = React.useRef(panelKey);
    React.useEffect(() => {
      if (prevKeyRef.current !== panelKey) {
        prevKeyRef.current = panelKey;
        if (panelKey === "content") onLayoutChanged?.({ content: 100 });
      }
    }, [panelKey, onLayoutChanged]);
    return <div data-panel-keys={panelKey}>{children}</div>;
  },
  ResizablePanel: ({ children, id, defaultSize }: { children: React.ReactNode; id?: string; defaultSize?: number | string }) => (
    <div data-panel-id={id} data-default-size={defaultSize !== undefined ? String(defaultSize) : undefined}>{children}</div>
  ),
  ResizableHandle: () => null,
}));
vi.mock("@multica/ui/components/ui/dropdown-menu", async (importOriginal) => ({
  ...await importOriginal<typeof import("@multica/ui/components/ui/dropdown-menu")>(),
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ render }: { render: React.ReactNode }) => <>{render}</>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSub: () => null,
  DropdownMenuItem: ({ children, onClick, disabled }: { children: React.ReactNode; onClick?: () => void; disabled?: boolean }) =>
    <button type="button" onClick={onClick} disabled={disabled}>{children}</button>,
  DropdownMenuSeparator: () => <hr />,
}));
vi.mock("@multica/ui/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render }: { render: React.ReactNode }) => <>{render}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../editor", async (importOriginal) => ({
  ...await importOriginal<object>(),
  TitleEditor: ({ defaultValue }: { defaultValue: string }) => <div>{defaultValue}</div>,
  ContentEditor: () => <div />,
}));
vi.mock("./project-star-map", () => ({ ProjectStarMap: () => <div data-testid="project-star-map" /> }));
vi.mock("./wiki/engineering-baseline", () => ({
  EngineeringBaselineWiki: () => <div data-testid="engineering-baseline-wiki"><WikiMaintainer /></div>,
}));
vi.mock("./engineering-board", () => ({
  EngineeringBoard: ({ wikiPageCount, latestWikiPage, onOpenIssues }: React.ComponentProps<typeof import("./engineering-board").EngineeringBoard>) => (
    <div data-testid="engineering-board">
      {wikiPageCount} {latestWikiPage?.title}
      {mocks.boardContent}
      <button onClick={() => onOpenIssues(1, ["todo"])}>M1 tasks</button>
    </div>
  ),
}));
vi.mock("./project-workbench-chat", () => ({ ProjectWorkbenchChat: ({ menu }: { menu: React.ReactNode }) => menu }));
vi.mock("../../issues/components/issue-detail", () => ({
  IssueDetail: ({ issueId, leadingAction }: { issueId: string; leadingAction?: React.ReactNode }) => (
    <div data-testid="issue-detail" data-issue-id={issueId}>{leadingAction}</div>
  ),
}));
vi.mock("@multica/core/issue-statuses/hooks", () => ({ useIssueStatuses: () => ({ statuses: [], colorOf: () => null, iconOf: () => null, categoryOf: () => "todo" }) }));
vi.mock("../../common/actor-avatar", () => ({ ActorAvatar: () => null }));
vi.mock("../../issues/components/priority-icon", () => ({ PriorityIcon: () => null }));
vi.mock("./project-resources-section", () => ({ ProjectResourcesSection: () => <div /> }));
vi.mock("./project-insights", () => ({ ProjectInsights: () => <div /> }));
vi.mock("./project-activity", () => ({ ProjectActivityPage: () => <div data-testid="project-activity" /> }));
vi.mock("./project-start-date-picker", () => ({ ProjectStartDatePicker: () => null }));
vi.mock("./project-due-date-picker", () => ({ ProjectDueDatePicker: () => null }));
vi.mock("../../issues/surface/issue-surface", () => ({
  IssueSurfaceWithStore: ({ store, renderHeader }: {
    store: React.ComponentProps<typeof ViewStoreProvider>["store"];
    renderHeader: (context: { issues: never[] }) => React.ReactNode;
  }) => <ViewStoreProvider store={store}>{renderHeader({ issues: [] })}</ViewStoreProvider>,
  IssueSurface: ({
    modes,
    renderHeader,
  }: {
    modes: string[];
    renderHeader?: (ctx: { controller: unknown }) => React.ReactNode;
  }) => {
    mocks.issueSurfaceModes = modes;
    return <ViewStoreProvider store={getIssueSurfaceViewStore(issueScopeKey({ type: "project", projectId: PROJECT.id }))}>{renderHeader?.({ controller: {} })}</ViewStoreProvider>;
  },
}));
vi.mock("../../issue-views/view-header", () => ({
  IssueViewHeader: ({ baseMenu, afterTitle, trailing }: { baseMenu?: React.ReactNode; afterTitle?: React.ReactNode; trailing?: React.ReactNode }) =>
    <header>{baseMenu}{afterTitle}{trailing}</header>,
}));

const PROJECT: Project = {
  id: "project-1", workspace_id: "workspace-1", title: "Launch Plan", description: null,
  icon: null, status: "in_progress", priority: "high", lead_type: null, lead_id: null,
  start_date: null, due_date: null, created_at: "2026-06-01T00:00:00Z", updated_at: "2026-06-01T00:00:00Z",
  issue_count: 3, done_count: 1, resource_count: 0,
};
const engineeringResponse = (enabled: boolean) => ({
  issueMilestones: {},
  engineering: {
    enabled, currentStage: 1, modeSummary: "", deciderMemberIds: [],
    stages: [{ stage: 1, title: "Stage 1", goal: "" }],
  },
});
let qc: QueryClient;
function makeAdapter(search: string): NavigationAdapter {
  return {
    push: mocks.push, replace: mocks.replace, back: vi.fn(), pathname: "/test-workspace/projects/project-1",
    searchParams: new URLSearchParams(search), hash: "", getShareableUrl: mocks.getShareableUrl,
  };
}
function renderProjectDetail(search = "", options: { cacheEngineering?: boolean } = {}) {
  if (options.cacheEngineering !== false) {
    qc.setQueryData(projectKeys.engineeringConfig("workspace-1", PROJECT.id), mocks.engineering);
  }
  qc.setQueryData(["members"], [{ user_id: "user-1", name: "User One", role: mocks.role }]);
  const view = (query: string) => (
    <QueryClientProvider client={qc}>
      <WorkspaceSlugProvider slug="test-workspace">
        <NavigationProvider value={makeAdapter(query)}><ProjectDetail projectId={PROJECT.id} /></NavigationProvider>
      </WorkspaceSlugProvider>
    </QueryClientProvider>
  );
  const rendered = renderWithI18n(view(search));
  return {
    ...rendered,
    navigate: (nextSearch: string) => rendered.rerender(view(nextSearch)),
  };
}

beforeEach(() => {
  mocks.role = "owner";
  mocks.boardContent = null;
  mocks.defaultLayout = undefined;
  mocks.onLayoutChanged.mockReset();
  mocks.engineering = null;
  mocks.issueSurfaceModes = [];
  mocks.dagGraphEnabledCalls = [];
  mocks.dagGraphNodes = [];
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(projectKeys.detail("workspace-1", PROJECT.id), PROJECT);
  qc.setQueryData(["agents"], []);
  qc.setQueryData(["pins"], []);
  mocks.copyText.mockReset().mockResolvedValue(true);
  mocks.copyTextAndHtml.mockReset().mockResolvedValue(true);
  mocks.deleteProject.mockReset().mockResolvedValue(undefined);
  mocks.getProject.mockReset().mockResolvedValue(PROJECT);
  mocks.getProjectMembers.mockReset().mockResolvedValue({ members: [], manager_id: null });
  mocks.getProjectSubscription.mockReset().mockResolvedValue(false);
  mocks.setProjectSubscription.mockReset().mockImplementation(async (_id: string, subscribed: boolean) => subscribed);
  mocks.updateProjectEngineering.mockReset().mockResolvedValue(engineeringResponse(true));
  mocks.getProjectEngineeringConfig.mockReset().mockImplementation(async () => mocks.engineering);
  mocks.getWikiAgent.mockReset().mockResolvedValue({ wiki_agent_id: null, can_manage: true, binding_epoch: 0, fact_sync_scope: [], turns: [] });
  mocks.getProjectWikiTree.mockReset().mockResolvedValue({ pages: [], limits: { maxDepth: 6, maxPages: 500 } });
  mocks.getProjectEngineeringPending.mockReset().mockResolvedValue({ issues: [] });
  mocks.toastError.mockReset();
  mocks.push.mockReset();
  mocks.replace.mockReset();
  setApiInstance({
    deleteProject: mocks.deleteProject, getProject: mocks.getProject, getProjectMembers: mocks.getProjectMembers,
    getProjectSubscription: mocks.getProjectSubscription, setProjectSubscription: mocks.setProjectSubscription,
    updateProjectEngineering: mocks.updateProjectEngineering,
    getProjectEngineeringConfig: mocks.getProjectEngineeringConfig,
    getProjectEngineeringPending: mocks.getProjectEngineeringPending,
    getWikiAgent: mocks.getWikiAgent, getProjectWikiTree: mocks.getProjectWikiTree, listRuntimes: async () => [],
  } as unknown as ApiClient);
  useProjectTabStore.setState({ lastTab: {} });
});
afterEach(async () => {
  await waitForEngineeringPreloads();
  qc.clear();
  useModalStore.getState().close();
});

describe("Lead project engineering", () => {
  const fullStore = getIssueSurfaceViewStore(issueScopeKey({ type: "project", projectId: PROJECT.id }));
  beforeEach(() => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1120);
    qc.setQueryData(["workspaces"], [{ id: "workspace-1", feature_flags: { multica_v1: true } }]);
    qc.setQueryData(projectKeys.detail("workspace-1", PROJECT.id), {
      ...PROJECT, lead_agent_id: "lead", chat_session_id: "chat", chat_session_owner_id: "user-1",
    });
    qc.setQueryData(issueListOptions("workspace-1").queryKey, { byStatus: {} });
    mocks.engineering = engineeringResponse(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    fullStore.getState().clearFilters();
  });

  async function renderWorkbench(search = "") {
    renderProjectDetail(search);
    await act(() => vi.dynamicImportSettled());
  }

  it("holds a cold Wiki link, switches to Star Map and returns without carrying either view's state", async () => {
    saveWorkbenchExpanded(PROJECT.id, true);
    const config = Promise.withResolvers<typeof mocks.engineering>();
    mocks.getProjectEngineeringConfig.mockReturnValue(config.promise);
    const view = renderProjectDetail("tab=wiki&page=guide&thread=t&section=intro&rev=1&view=diff&keep=1", { cacheEngineering: false });
    const back = screen.getByTestId("project-activity-back-to-chat");
    expect(screen.queryByTestId("project-workbench")).toBeNull();
    config.resolve(mocks.engineering);
    expect(await screen.findByTestId("engineering-baseline-wiki")).toBeInTheDocument();
    fireEvent.click(back);
    expect(readSavedWorkbenchExpanded(PROJECT.id)).toBe(false);
    expect(mocks.replace).toHaveBeenCalledWith("/test-workspace/projects/project-1?keep=1");
    view.navigate("tab=star_map&intent=chain&focus=i&milestone=1");
    expect(await screen.findByTestId("project-star-map")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Toggle right sidebar" })).toBeNull();
    fireEvent.click(screen.getByTestId("project-activity-back-to-chat"));
    expect(mocks.replace).toHaveBeenLastCalledWith("/test-workspace/projects/project-1");
  });

  it("returns a disabled Wiki to the workbench with the enable action", async () => {
    mocks.engineering = engineeringResponse(false);
    await renderWorkbench("tab=wiki&page=guide");
    expect(screen.getByTestId("project-workbench")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enable Engineering" })).toBeInTheDocument();
    expect(mocks.replace).toHaveBeenCalledWith("/test-workspace/projects/project-1?tab=overview");
  });

  it("opens a board mention in the workbench detail and returns to Overview", async () => {
    qc.setQueryData(issueKeys.detail("workspace-1", "issue-2"), { id: "issue-2", identifier: "DEV-2", status: "todo" });
    mocks.boardContent = (
      <EngineeringDecisions
        workspaceSlug="test-workspace" reviewStage={null} onReview={vi.fn()}
        issues={[{
          id: "issue-1", identifier: "DEV-1", title: "Check dependency", status: "blocked", parent_issue_id: null,
          comment: {
            type: "comment", id: "comment-1", actor_type: "member", actor_id: "user-1",
            created_at: "2026-01-01T00:00:00Z", content: "[DEV-2](mention://issue/issue-2)",
          },
        }]}
      />
    );
    await renderWorkbench("tab=overview");
    const link = await screen.findByRole("link", { name: "DEV-2" });
    expect(link.closest("[data-peek-layout]")).toBeNull();
    fireEvent.click(link);
    expect(screen.getByTestId("issue-detail")).toHaveAttribute("data-issue-id", "issue-2");
    const back = screen.getByTestId("project-workbench-back-btn");
    expect(back).toHaveTextContent("Overview");
    fireEvent.click(back);
    expect(screen.getByRole("link", { name: "DEV-2" })).toBe(link);
  });

  it("uses the visible right tab and round-trips milestones, including zero and clear, across split and full issues", async () => {
    useProjectTabStore.getState().remember(PROJECT.id, "wiki");
    saveWorkbenchTab(PROJECT.id, "overview");
    await renderWorkbench();
    fireEvent.click(await screen.findByRole("button", { name: "M1 tasks" }));
    expect(mocks.getProjectEngineeringPending).toHaveBeenCalledTimes(1);
    expect(mocks.dagGraphEnabledCalls.at(-1)).toBe(false);
    expect(screen.getByTestId("project-workbench-issues-filter-btn")).toHaveTextContent("2");
    expect(screen.getByText("M1 · Stage 1")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("project-workbench-expand-btn"));
    expect(fullStore.getState()).toMatchObject({ engineeringMilestone: 1, statusFilters: ["todo"] });
    act(() => fullStore.setState({ engineeringMilestone: 0 }));
    fireEvent.click(screen.getByTestId("project-workbench-restore-split-btn"));
    expect(screen.getByText("No milestone")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove Milestone filter" }));
    expect(screen.queryByText("No milestone")).toBeNull();
    expect(screen.getByTestId("project-workbench-issues-filter-btn")).toHaveTextContent("1");
    fireEvent.click(screen.getByTestId("project-workbench-expand-btn"));
    expect(fullStore.getState()).toMatchObject({ engineeringMilestone: undefined, statusFilters: ["todo"] });
  });

  it("restores the visible saved view milestone and leaves that view intact when the split filter changes", async () => {
    const scope = { scope_type: "project", scope_id: PROJECT.id } as const;
    const key = issueViewContainerKey("workspace-1", scope);
    const view = IssueViewSchema.parse({ id: "artwork" });
    qc.setQueryData(issueViewListOptions("workspace-1", scope).queryKey, [view]);
    const saved = getIssueSurfaceViewStore(savedViewItemId(view.id));
    saveWorkbenchTab(PROJECT.id, "issues");
    await renderWorkbench();
    expect(screen.queryByRole("button", { name: "Remove Milestone filter" })).toBeNull();
    expect(screen.getByTestId("project-workbench-issues-filter-btn")).not.toHaveTextContent("0");
    fireEvent.click(screen.getByTestId("project-workbench-expand-btn"));
    act(() => {
      saved.setState({ engineeringMilestone: 1 });
      useActiveIssueViewStore.getState().setActive(key, view.id);
    });
    fireEvent.click(screen.getByTestId("project-workbench-restore-split-btn"));
    expect(screen.getByText("M1 · Stage 1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove Milestone filter" }));
    fireEvent.click(screen.getByTestId("project-workbench-expand-btn"));
    expect(useActiveIssueViewStore.getState().active[key]).toBeUndefined();
    expect(saved.getState().engineeringMilestone).toBe(1);
    saved.getState().clearFilters();
  });
});

describe("ProjectDetail engineering shell", () => {
  it.each([true, false])("gates an unrelated admin's public lead picker with Engineering enabled=%s", (enabled) => {
    mocks.role = "admin";
    mocks.engineering = engineeringResponse(enabled);
    qc.setQueryData(["members"], [{ user_id: "user-1", name: "User One", role: mocks.role }]);
    qc.setQueryData(projectKeys.engineeringConfig("workspace-1", PROJECT.id), mocks.engineering);
    renderWithI18n(<QueryClientProvider client={qc}>
      <ProjectLeadPicker project={PROJECT} handleUpdate={vi.fn()} renderTrigger={() => <button>Change lead</button>} />
    </QueryClientProvider>);
    const trigger = screen.getByRole("button", { name: "Change lead" });
    if (enabled) expect(trigger).toBeDisabled();
    else expect(trigger).toBeEnabled();
  });

  it("shows five project views and only the single header settings action when enabled", async () => {
    mocks.engineering = engineeringResponse(true);
    renderProjectDetail();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Overview", "Star Map", "Issues3", "Baseline Wiki0", "Activity",
    ]);
    expect(await screen.findByRole("button", { name: "Ask Wiki Agent" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Assign maintainer" })).toBeEnabled();
    expect(screen.getByText("Unassigned")).toBeVisible();
    // Only the top-right settings button exists; left menu does not render an engineering item once enabled.
    expect(screen.getAllByRole("button", { name: /^Engineering settings/ })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Enable Engineering" })).not.toBeInTheDocument();
    expect((await screen.findByTestId("engineering-board")).closest("[data-peek-layout]")).toBeInTheDocument();
  });

  it("keeps the five-view header and excludes dag mode on the Issues tab", () => {
    mocks.engineering = engineeringResponse(true);
    renderProjectDetail("tab=issues");
    expect(screen.getByRole("tab", { name: /Baseline Wiki/ })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Engineering settings/ })).toHaveLength(1);
    expect(mocks.issueSurfaceModes).toEqual(["board", "list", "table", "swimlane", "gantt"]);
  });

  it.each([
    ["overview", "Assign maintainer", null],
    ["wiki", "Manage", "agent"],
  ] as const)("opens the project settings from the %s maintainer shortcut", async (tab, label, agent) => {
    mocks.engineering = engineeringResponse(true);
    mocks.getWikiAgent.mockResolvedValue({ wiki_agent_id: agent, can_manage: true, binding_epoch: 1, fact_sync_scope: [], turns: [] });
    renderProjectDetail("tab=" + tab);
    fireEvent.click(await screen.findByRole("button", { name: label }));
    const settings = await screen.findByRole("dialog", { name: "Engineering settings" });
    expect(within(settings).getByRole("heading", { name: "Wiki maintainer" })).toBeVisible();
  });

  it("uses lightweight config only and skips engineering queries when disabled", async () => {
    mocks.engineering = engineeringResponse(false);
    renderProjectDetail("", { cacheEngineering: false });
    const enableButton = await screen.findByRole("button", { name: "Enable Engineering" });
    expect(mocks.getProjectEngineeringConfig).toHaveBeenCalledWith("workspace-1", PROJECT.id);
    expect(mocks.dagGraphEnabledCalls.every((enabled) => !enabled)).toBe(true);
    expect(mocks.getWikiAgent).not.toHaveBeenCalled();
    expect(mocks.getProjectEngineeringPending).not.toHaveBeenCalled();
    expect(mocks.getProjectWikiTree).not.toHaveBeenCalled();
    expect(screen.queryByRole("tab", { name: /Baseline Wiki/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole("tab")).toHaveLength(4);
    fireEvent.click(enableButton);
    await waitFor(() => expect(mocks.updateProjectEngineering).toHaveBeenCalledWith("workspace-1", PROJECT.id, { enabled: true }));
  });

  it.each(["member", "admin"])("hides the enable entry from an unrelated %s", (role) => {
    mocks.role = role;
    mocks.engineering = engineeringResponse(false);
    renderProjectDetail();
    expect(screen.queryByRole("button", { name: "Enable Engineering" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("tab")).toHaveLength(4);
  });

  it.each([null, {}])("keeps the base project UI for a null or malformed engineering response", (engineering) => {
    mocks.engineering = engineering;
    renderProjectDetail();
    expect(screen.queryByRole("button", { name: "Engineering settings" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("tab")).toHaveLength(4);
    expect(screen.getByRole("button", { name: "Copy link" })).toBeInTheDocument();
  });

  it("renders ProjectActivityPage directly on Activity without nested tabs when enabled", () => {
    mocks.engineering = engineeringResponse(true);
    renderProjectDetail("tab=activity&feed=wiki");
    expect(screen.getByTestId("project-activity")).toBeInTheDocument();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Overview", "Star Map", "Issues3", "Baseline Wiki0", "Activity",
    ]);
  });

  it("keeps Overview on EngineeringBoard even when legacy stage/group params are present", async () => {
    mocks.engineering = engineeringResponse(true);
    renderProjectDetail("tab=overview&stage=2&group=todo");
    expect(await screen.findByTestId("engineering-board")).toBeInTheDocument();
  });

  it("mounts the project star map as a first-class view", async () => {
    mocks.engineering = engineeringResponse(false);
    renderProjectDetail("tab=star_map&focus=issue-1");
    expect(await screen.findByTestId("project-star-map")).toBeInTheDocument();
    expect(screen.queryByTestId("engineering-board")).not.toBeInTheDocument();
  });

  it("returns a disabled Wiki deep link to Overview and strips Wiki params", async () => {
    mocks.engineering = engineeringResponse(false);
    renderProjectDetail("tab=wiki&page=architecture&section=intro");
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith("/test-workspace/projects/project-1?tab=overview"));
  });

  it.each([
    ["tab=wiki&page=architecture&section=intro", "engineering-baseline-wiki"],
    ["tab=star_map&focus=issue-1", "project-star-map"],
  ])("can collapse the sidebar after returning to Overview from %s", async (search, page) => {
    mocks.engineering = engineeringResponse(true);
    const view = renderProjectDetail(search);
    expect(await screen.findByTestId(page)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Toggle right sidebar" })).toBeNull();

    view.navigate("tab=overview");
    const toggle = await screen.findByRole("button", { name: "Toggle right sidebar" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("preserves and retries a Wiki deep link when the config request fails", async () => {
    mocks.getProjectEngineeringConfig.mockRejectedValue(new Error("offline"));
    renderProjectDetail("tab=wiki&page=arch&section=intro&thread=t1", { cacheEngineering: false });
    expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(mocks.replace).not.toHaveBeenCalled();
    mocks.getProjectEngineeringConfig.mockResolvedValue(engineeringResponse(true));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("engineering-baseline-wiki")).toBeInTheDocument();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it.each([
    [new Error("offline"), "Could not save engineering settings. Try again."],
    [new ApiError("invalid", 422, "Invalid"), "Check the milestone name, goal and engineering settings."],
    [new ApiError("denied", 403, "Forbidden"), "Only deciders can change engineering settings."],
  ])("reports a project-menu enable failure after the menu closes (%s)", async (cause, message) => {
    mocks.engineering = engineeringResponse(false);
    mocks.updateProjectEngineering.mockRejectedValue(cause);
    renderProjectDetail();
    fireEvent.click(screen.getByRole("button", { name: "Enable Engineering" }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(message));
  });

  it("preserves a collapsed sidebar across Overview → Wiki → Star Map → Overview without overwriting layout preference", async () => {
    mocks.engineering = engineeringResponse(true);
    mocks.defaultLayout = { content: 100, sidebar: 0 };
    const view = renderProjectDetail("tab=overview");
    expect(await screen.findByTestId("engineering-board")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Toggle right sidebar" })).toHaveAttribute("aria-expanded", "false");
    expect(view.container.querySelector('[data-panel-id="sidebar"]')).toHaveAttribute("data-default-size", "0");
    const overviewSection = view.container.querySelector("[data-project-engineering-overview]");
    expect(overviewSection).not.toBeNull();
    expect(overviewSection?.className).not.toContain("h-[620px]");

    view.navigate("tab=wiki");
    expect(await screen.findByTestId("engineering-baseline-wiki")).toBeInTheDocument();
    expect(view.container.querySelector('[data-panel-id="sidebar"]')).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Toggle right sidebar" })).not.toBeInTheDocument();
    expect(mocks.onLayoutChanged).not.toHaveBeenCalled();

    view.navigate("tab=star_map");
    expect(await screen.findByTestId("project-star-map")).toBeInTheDocument();
    expect(view.container.querySelector('[data-panel-id="sidebar"]')).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Toggle right sidebar" })).not.toBeInTheDocument();
    expect(mocks.onLayoutChanged).not.toHaveBeenCalled();

    view.navigate("tab=overview");
    expect(await screen.findByTestId("engineering-board")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Toggle right sidebar" })).toHaveAttribute("aria-expanded", "false");
    expect(view.container.querySelector('[data-panel-id="sidebar"]')).toHaveAttribute("data-default-size", "0");
    expect(mocks.onLayoutChanged).not.toHaveBeenCalled();
  });

  it("seeds the initial Wiki page in parallel and keeps overview subscribed to tree invalidation", async () => {
    const initialPage = {
      page: {
        id: "44444444-4444-4444-8444-444444444444", slug: "overview", title: "Overview", parentId: null, position: 0,
        archivedAt: null, currentRevisionNumber: 1, createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z",
      },
      revision: {
        id: "55555555-5555-4555-8555-555555555555", pageId: "44444444-4444-4444-8444-444444444444",
        revisionNumber: 1, revisionKind: "create" as const, title: "Overview", slug: "overview",
        parentId: null, position: 0, archivedAt: null, contentMarkdown: "## Intro\nBody", changeSummary: "",
        baseRevisionId: null, restoredFromRevisionId: null, sourceIssueId: null,
        createdByType: "member" as const, createdById: "22222222-2222-4222-8222-222222222222",
        createdByTaskId: null, createdAt: "2026-10-01T00:00:00Z",
      },
      contentMarkdown: "## Intro\nBody", sections: [], referencedSections: [],
      links: [], backlinks: [], relatedIssues: [], mentionedIssues: [], attachments: [],
    };
    const configDeferred = Promise.withResolvers<typeof mocks.engineering>();
    mocks.getProjectEngineeringConfig.mockImplementation(() => configDeferred.promise);
    mocks.getProjectWikiTree.mockResolvedValue({
      pages: [{ ...initialPage.page, depth: 1, current: null, revisionCount: 1, sections: [{ anchor: "Intro", title: "Intro", level: 2 }] }],
      limits: { maxDepth: 6, maxPages: 500 },
      initialPage,
    });

    const view = renderProjectDetail("tab=wiki&page=overview", { cacheEngineering: false });
    // Tree starts immediately without waiting for /engineering config.
    await waitFor(() => expect(mocks.getProjectWikiTree).toHaveBeenCalledTimes(1));
    expect(mocks.getProjectWikiTree).toHaveBeenCalledWith("workspace-1", PROJECT.id, {
      sections: true, includeInitialPage: true, initialPage: "overview",
    });
    // Initial page seeded directly into projectWikiPageOptions cache.
    const pageKey = projectWikiPageOptions("workspace-1", PROJECT.id, "overview", WIKI_PAGE_READ_OPTIONS).queryKey;
    await waitFor(() => expect(qc.getQueryData(pageKey)).toEqual(initialPage));

    configDeferred.resolve(engineeringResponse(true));
    expect(await screen.findByTestId("engineering-baseline-wiki")).toBeInTheDocument();
    expect(mocks.getProjectWikiTree).toHaveBeenCalledTimes(1);

    expect(mocks.getProjectEngineeringPending).not.toHaveBeenCalled();
    // A cached full tree must not disable overview updates.
    view.navigate("tab=overview");
    expect(await screen.findByTestId("engineering-board")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("engineering-board")).toHaveTextContent("1 Overview"));
    expect(mocks.getProjectEngineeringPending).toHaveBeenCalledTimes(1);
    mocks.getProjectWikiTree.mockResolvedValue({ pages: [
      initialPage.page, { ...initialPage.page, id: "other", title: "New page", updatedAt: "2026-11-01T00:00:00Z" },
    ] });
    await qc.invalidateQueries({ queryKey: projectKeys.wikiRoot("workspace-1", PROJECT.id) });
    await waitFor(() => expect(screen.getByTestId("engineering-board")).toHaveTextContent("2 New page"));
    expect(mocks.getProjectWikiTree).toHaveBeenLastCalledWith("workspace-1", PROJECT.id, { sections: false });
  });

  it("silently ignores 409 engineering_disabled from parallel wiki tree fetch and falls back to overview", async () => {
    mocks.getProjectEngineeringConfig.mockResolvedValue(engineeringResponse(false));
    mocks.getProjectWikiTree.mockRejectedValue(new ApiError("disabled", 409, "Conflict", { code: "engineering_disabled" }));

    renderProjectDetail("tab=wiki&page=overview", { cacheEngineering: false });
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith("/test-workspace/projects/project-1?tab=overview"));
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("silently falls back to overview when cached config is enabled but tree returns 409 engineering_disabled", async () => {
    mocks.engineering = engineeringResponse(true);
    mocks.getProjectWikiTree.mockRejectedValue(new ApiError("disabled", 409, "Conflict", { code: "engineering_disabled" }));

    renderProjectDetail("tab=wiki&page=overview");
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith("/test-workspace/projects/project-1?tab=overview"));
    expect(screen.queryByTestId("engineering-baseline-wiki")).not.toBeInTheDocument();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("opens the board after enabling engineering following a wiki deep link", async () => {
    const emptyConfig = (enabled: boolean) => ({
      engineering: { ...engineeringResponse(enabled).engineering, stages: [] },
    });
    mocks.engineering = emptyConfig(false);
    mocks.getProjectWikiTree.mockRejectedValueOnce(new ApiError("disabled", 409, "Conflict", { code: "engineering_disabled" }));
    const view = renderProjectDetail("tab=wiki", { cacheEngineering: false });
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith("/test-workspace/projects/project-1?tab=overview"));
    view.navigate("tab=overview");
    const enable = await screen.findByRole("button", { name: "Enable Engineering" });
    await waitFor(() => expect(qc.getQueryState(projectKeys.wikiTree("workspace-1", PROJECT.id, true))?.status).toBe("error"));
    mocks.updateProjectEngineering.mockImplementation(async () => (mocks.engineering = emptyConfig(true)));
    fireEvent.click(enable);
    await waitFor(() => expect(screen.getByRole("tab", { name: /Baseline Wiki/ })).toBeInTheDocument());
    await waitFor(() => expect(mocks.getProjectWikiTree).toHaveBeenCalledWith("workspace-1", PROJECT.id, { sections: false }));
    expect(await screen.findByTestId("engineering-board")).toBeInTheDocument();
  });

  it("shows the setup hint even when historical sub-issues carry issue.stage values", async () => {
    mocks.engineering = {
      engineering: { ...engineeringResponse(true).engineering, stages: [] },
    };
    mocks.dagGraphNodes = [
      { id: "child-1", title: "Child", projectId: PROJECT.id, stage: 1, status: "todo", statusCategory: "unstarted", parentIssueId: "parent-1" },
    ];
    renderProjectDetail("tab=overview");
    expect(await screen.findByText(/Ask an agent/)).toBeInTheDocument();
  });

  it("reopens engineering settings on renewed navigation to the same URL", async () => {
    mocks.engineering = engineeringResponse(true);
    const target = "tab=overview&engineering_settings=1";
    const page = renderProjectDetail(target);
    const dialog = await screen.findByRole("dialog", { name: "Engineering settings" });
    expect(mocks.replace).toHaveBeenCalledWith("/test-workspace/projects/project-1?tab=overview");
    page.navigate("tab=overview");
    fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Engineering settings" })).toBeNull());
    mocks.replace.mockClear();
    page.navigate(target);
    expect(await screen.findByRole("dialog", { name: "Engineering settings" })).toBeVisible();
  });
});
