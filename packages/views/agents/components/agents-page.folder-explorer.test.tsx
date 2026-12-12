// @vitest-environment jsdom

import React, { useMemo, useState, useSyncExternalStore } from "react";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent } from "@multica/core/types";
import type { AgentFolderTree } from "@multica/core/api/schemas";
import { renderWithI18n } from "../../test/i18n";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";

const apiMock = vi.hoisted(() => ({
  createAgentFolder: vi.fn(),
  updateAgentFolder: vi.fn(),
  deleteAgentFolder: vi.fn(),
  setAgentPlacement: vi.fn(),
  setAgentSquadPlacement: vi.fn(),
  archiveAgent: vi.fn(),
  restoreAgent: vi.fn(),
}));

const mocks = vi.hoisted(() => ({
  searchListeners: new Set<() => void>(),
  agents: [] as Agent[],
  folderTree: null as AgentFolderTree | null | undefined,
  currentUserId: "user-1",
  members: [] as { user_id: string; role: string }[],
  viewState: {
    scope: "all",
    search: "",
    setSearch: vi.fn(),
    sortField: "name",
    sortDirection: "asc" as string,
    hiddenColumns: [] as string[],
    filters: {
      availability: [] as string[],
      runtimes: [] as string[],
      owners: [] as string[],
      models: [] as string[],
      access: [] as string[],
    },
    setScope: vi.fn(),
    toggleSort: vi.fn(),
    setSortField: vi.fn(),
    setSortDirection: vi.fn(),
    toggleColumn: vi.fn(),
    toggleFilter: vi.fn(),
    clearFilters: vi.fn(),
  },
}));

vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQuery: (options: { queryKey?: readonly unknown[] }) => {
    const key = options.queryKey ?? [];
    if (key[0] === "agents") {
      return { data: mocks.agents, isLoading: false, error: null, refetch: vi.fn() };
    }
    if (key.includes("agent-folders")) {
      return {
        data: mocks.folderTree,
        isLoading: false,
        error: null,
        failureCount: 0,
        refetch: vi.fn(),
      };
    }
    if (key[0] === "members") {
      return { data: mocks.members, isLoading: false, error: null, refetch: vi.fn() };
    }
    return { data: [], isLoading: false, isPending: false, error: null, refetch: vi.fn() };
  },
  useQueryClient: () => ({ invalidateQueries: vi.fn(), setQueryData: vi.fn() }),
  queryOptions: <T,>(opts: T) => opts,
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, getItemKey }: {
    count: number;
    getItemKey: (index: number) => string | number;
  }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: getItemKey(index),
        start: index * 64,
        end: (index + 1) * 64,
        size: 64,
      })),
    getTotalSize: () => count * 64,
  }),
}));

vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (state: unknown) => unknown) =>
    selector({ user: { id: mocks.currentUserId } }),
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/api")>()),
  api: apiMock,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@multica/core/paths", () => ({
  useWorkspacePaths: () => ({
    agents: () => "/acme/agents",
    newAgent: () => "/acme/agents/new",
    newAgentManual: () => "/acme/agents/new/manual",
    agentDetail: (id: string) => `/acme/agents/${id}`,
    squadDetail: (id: string) => `/acme/squads/${id}`,
    runtimes: () => "/acme/runtimes",
  }),
}));
vi.mock("@multica/core/workspace/queries", () => ({
  agentListOptions: () => ({ queryKey: ["agents"] }),
  memberListOptions: () => ({ queryKey: ["members"] }),
  workspaceKeys: { agents: (wsId: string) => ["agents", wsId] },
}));
vi.mock("@multica/core/agents/folder-queries", () => ({
  agentFolderTreeOptions: () => ({ queryKey: ["workspaces", "ws-1", "agent-folders"] }),
  invalidateAgentFolderQueries: vi.fn(),
}));
vi.mock("@multica/core/runtimes", () => ({
  runtimeListOptions: () => ({ queryKey: ["runtimes"] }),
  runtimeDisplayLabel: () => "runtime",
}));
vi.mock("@multica/core/agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/agents")>()),
  isAgentRuntimeBound: () => true,
  agentRunCounts30dOptions: () => ({ queryKey: ["agent-run-counts"] }),
  useWorkspaceActivityMap: () => ({ byAgent: new Map(), loading: false }),
  useWorkspacePresenceMap: () => ({ byAgent: new Map(), loading: false }),
  VISIBILITY_TOOLTIP: { private: "Private", workspace: "Workspace" },
  effectiveAccessScope: () => "workspace",
  ALL_ACCESS_SCOPES: ["workspace", "specific-people", "owner-only"],
}));
vi.mock("@multica/core/agents/stores", () => ({
  useAgentsViewStore: (selector: (state: unknown) => unknown) =>
    useSyncExternalStore(
      (listener) => {
        mocks.searchListeners.add(listener);
        return () => { mocks.searchListeners.delete(listener); };
      },
      () => selector(mocks.viewState),
    ),
  AGENT_DEFAULT_HIDDEN_COLUMNS: [],
  AGENT_SCOPES: ["mine", "all", "archived"],
}));
vi.mock("@multica/core/workspace/avatar-url", () => ({
  resolvePublicFileUrl: (url: string | null) => url,
}));
vi.mock("../../common/actor-avatar", () => ({ ActorAvatar: () => null }));
vi.mock("@multica/ui/components/common/actor-avatar", () => ({
  ActorAvatar: ({ name }: { name: string }) => (
    <span data-testid="folder-avatar">{name.slice(0, 2).toUpperCase()}</span>
  ),
}));
vi.mock("@multica/ui/components/ui/tooltip", async (importOriginal) => ({
  ...await importOriginal<typeof import("@multica/ui/components/ui/tooltip")>(),
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render }: { render: React.ReactNode }) => <>{render}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <div role="tooltip">{children}</div>
  ),
}));
vi.mock("@multica/ui/components/ui/skeleton", () => ({
  Skeleton: (props: Record<string, unknown>) => <div data-testid="skeleton" {...props} />,
}));
vi.mock("../presence", () => ({ availabilityConfig: {} }));
vi.mock("./agent-list-toolbar", () => ({
  countActiveFilterDimensions: (filters: Record<string, string[]>) =>
    Object.values(filters).filter((values) => values.length > 0).length,
  AgentListFilterMenu: () => null,
}));
vi.mock("../../layout/collection-page", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../layout/collection-page")>()),
  CollectionSearch: ({ value, onChange, label }: {
    value: string;
    onChange: (value: string) => void;
    label: string;
  }) => (
    <input aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}));

import { AgentsPage } from "./agents-page";

const BASE_AGENT: Agent = {
  id: "agent-base",
  workspace_id: "ws-1",
  runtime_id: "runtime-1",
  name: "Base Agent",
  description: "",
  instructions: "",
  avatar_url: null,
  runtime_mode: "cloud",
  runtime_config: {},
  custom_args: [],
  visibility: "workspace",
  permission_mode: "private",
  invocation_targets: [],
  status: "idle",
  max_concurrent_tasks: 1,
  model: "claude",
  owner_id: "user-1",
  skills: [],
  created_at: "2026-06-01T00:00:00Z",
  updated_at: "2026-06-01T00:00:00Z",
  archived_at: null,
  archived_by: null,
};

function makeAgent(id: string, name: string, over: Partial<Agent> = {}): Agent {
  return { ...BASE_AGENT, id, name, ...over };
}

const LOOSE = makeAgent("a-loose", "loose-agent");
const PLACED = makeAgent("a-placed", "placed-agent");
const LEADER = makeAgent("a-leader", "squad-leader");
const MEMBER = makeAgent("a-member", "squad-member", { owner_id: "user-2" });
const BOTH = makeAgent("a-both", "dual-agent");
const OTHER = makeAgent("a-other", "other-agent", { owner_id: "user-2" });
const ARCHIVED = makeAgent("a-archived", "archived-agent", {
  archived_at: "2026-08-01T00:00:00Z",
});

const folderTree: AgentFolderTree = {
  folders: [
    { id: "f-design", workspaceId: "ws-1", parentId: null, name: "Design", createdAt: "", updatedAt: "" },
    { id: "f-research", workspaceId: "ws-1", parentId: "f-design", name: "Research", createdAt: "", updatedAt: "" },
    { id: "f-eng", workspaceId: "ws-1", parentId: null, name: "Engineering", createdAt: "", updatedAt: "" },
  ],
  placements: [
    { agentId: "a-placed", folderId: "f-design" },
    { agentId: "a-both", folderId: "f-research" },
    { agentId: "a-archived", folderId: "f-design" },
  ],
  squads: [
    {
      squadId: "sq-game",
      name: "Game design",
      avatarUrl: null,
      leaderId: "a-leader",
      creatorId: "user-1",
      parentId: null,
      agentIds: ["a-leader", "a-member", "a-both"],
    },
    {
      squadId: "sq-ops",
      name: "Ops",
      avatarUrl: null,
      leaderId: "a-hidden",
      creatorId: "user-2",
      parentId: null,
      agentIds: [],
    },
    {
      squadId: "sq-growth",
      name: "Growth",
      avatarUrl: null,
      leaderId: "a-leader",
      creatorId: "user-1",
      parentId: null,
      agentIds: ["a-both"],
    },
  ],
};

type NavController = {
  path: string;
  push: Mock<(path: string) => void>;
  replace: Mock<(path: string) => void>;
  back: Mock<() => void>;
};

function NavigationHarness({ controller, initialPath, children }: {
  controller: NavController;
  initialPath: string;
  children: React.ReactNode;
}) {
  const [history, setHistory] = useState({ entries: [initialPath], index: 0 });
  const [, setVersion] = useState(0);
  const currentPath = history.entries[history.index]!;
  controller.path = currentPath;
  useMemo(() => {
    controller.push.mockImplementation((path: string) => {
      setHistory((previous) => ({
        entries: [...previous.entries.slice(0, previous.index + 1), path],
        index: previous.index + 1,
      }));
    });
    controller.replace.mockImplementation((path: string) => {
      setHistory((previous) => ({
        ...previous,
        entries: previous.entries.map((entry, index) => index === previous.index ? path : entry),
      }));
    });
    controller.back.mockImplementation(() => {
      setHistory((previous) => ({ ...previous, index: Math.max(0, previous.index - 1) }));
    });
    mocks.viewState.setScope.mockImplementation((scope: string) => {
      mocks.viewState.scope = scope;
      setVersion((version) => version + 1);
    });
  }, [controller]);
  const url = new URL(currentPath, "https://example.test");
  const adapter: NavigationAdapter = {
    push: controller.push,
    replace: controller.replace,
    back: controller.back,
    pathname: url.pathname,
    searchParams: new URLSearchParams(url.search),
    hash: url.hash,
    getShareableUrl: (path) => path,
    openInNewTab: vi.fn(),
  };
  return <NavigationProvider value={adapter}>{children}</NavigationProvider>;
}

function renderPage(initialPath = "/acme/agents") {
  const controller: NavController = {
    path: initialPath,
    push: vi.fn<(path: string) => void>(),
    replace: vi.fn<(path: string) => void>(),
    back: vi.fn<() => void>(),
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <NavigationHarness controller={controller} initialPath={initialPath}>
        <AgentsPage />
      </NavigationHarness>
    </QueryClientProvider>,
  );
  return { ...result, controller };
}

async function expandFolder(name: string) {
  await userEvent.click(await screen.findByRole("button", { name: `Expand ${name}` }));
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  mocks.agents = [LOOSE, PLACED, LEADER, MEMBER, BOTH, OTHER, ARCHIVED];
  mocks.folderTree = folderTree;
  mocks.currentUserId = "user-1";
  mocks.members = [{ user_id: "user-1", role: "member" }];
  mocks.viewState.scope = "all";
  mocks.viewState.search = "";
  mocks.viewState.setSearch.mockImplementation((value: string) => {
    mocks.viewState.search = value;
    mocks.searchListeners.forEach((listener) => listener());
  });
  mocks.viewState.hiddenColumns = [];
  for (const key of Object.keys(mocks.viewState.filters) as (keyof typeof mocks.viewState.filters)[]) {
    mocks.viewState.filters[key] = [];
  }
  apiMock.setAgentPlacement.mockResolvedValue({ updated: true });
  apiMock.setAgentSquadPlacement.mockResolvedValue({ updated: true });
});

describe("AgentsPage squad folders", () => {
  it("renders virtual squads, leaders, and custom placements without duplicating entities", async () => {
    renderPage();
    const squad = await screen.findByRole("button", { name: "Expand Game design" });
    expect(squad.textContent).toContain("Squad");
    expect(squad.textContent).toContain("3 agents");
    expect(within(squad).getAllByTestId("folder-avatar")[0]).toBeTruthy();
    await expandFolder("Game design");
    await expandFolder("Design");
    await expandFolder("Research");
    expect(await screen.findAllByText("dual-agent")).toHaveLength(2);
    expect(screen.getByText("Leader")).toBeTruthy();
    expect(document.querySelector('[data-row-id="agent-sq-game-a-both"]')).not.toBeNull();
    expect(document.querySelector('[data-row-id="agent-f-research-a-both"]')).not.toBeNull();
  });

  it("scopes squad contents and counts to the current page scope", async () => {
    mocks.viewState.scope = "mine";
    renderPage();
    await expandFolder("Game design");
    expect(await screen.findByText("squad-leader")).toBeTruthy();
    expect(screen.getByText("dual-agent")).toBeTruthy();
    expect(screen.queryByText("squad-member")).toBeNull();
    expect(screen.getByRole("button", { name: "Collapse Game design" }).textContent).toContain("2 agents");
  });

  it("reflects squad renames, membership changes, and archival from new tree data", async () => {
    const { controller, rerender } = renderPage();
    expect(await screen.findByRole("button", { name: "Expand Game design" })).toBeTruthy();
    mocks.folderTree = {
      ...folderTree,
      squads: folderTree.squads.map((squad) =>
        squad.squadId === "sq-game"
          ? { ...squad, name: "Game design v2", agentIds: [...squad.agentIds, "a-loose"] }
          : squad,
      ),
    };
    rerender(
      <NavigationHarness controller={controller} initialPath="/acme/agents">
        <AgentsPage />
      </NavigationHarness>,
    );
    expect(await screen.findByRole("button", { name: "Expand Game design v2" })).toBeTruthy();
    expect(screen.queryByText("loose-agent")).toBeNull();

    mocks.folderTree = {
      ...folderTree,
      squads: folderTree.squads.filter((squad) => squad.squadId !== "sq-game"),
    };
    rerender(
      <NavigationHarness controller={controller} initialPath="/acme/agents">
        <AgentsPage />
      </NavigationHarness>,
    );
    expect(await screen.findByText("squad-leader")).toBeTruthy();
    expect(screen.getByText("squad-member")).toBeTruthy();
    expect(screen.queryByText("dual-agent")).toBeNull();
  });
});

describe("AgentsPage folder permissions and mutations", () => {
  it("lets a squad creator move the virtual folder through squad placement", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Game design" }));
    await userEvent.click(await screen.findByText("Move to..."));
    await userEvent.click(await screen.findByRole("button", { name: "Design" }));
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() =>
      expect(apiMock.setAgentSquadPlacement).toHaveBeenCalledWith("ws-1", "sq-game", "f-design"),
    );
  });

  it("explains the non-creator gate and permits an admin override", async () => {
    const first = renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Ops" }));
    expect((await screen.findByText("Move to...")).closest("[data-disabled]")).toBeTruthy();
    expect(
      screen.getByText("Only the squad creator or a workspace owner/admin can move this squad folder."),
    ).toBeTruthy();
    first.unmount();

    mocks.members = [{ user_id: "user-1", role: "admin" }];
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Ops" }));
    const move = await screen.findByText("Move to...");
    expect(move.closest("[data-disabled]")).toBeNull();
    await userEvent.click(move);
    await userEvent.click(await screen.findByRole("button", { name: "Design" }));
    await userEvent.click(screen.getAllByRole("button", { name: "Move" }).pop()!);
    await waitFor(() =>
      expect(apiMock.setAgentSquadPlacement).toHaveBeenCalledWith("ws-1", "sq-ops", "f-design"),
    );
  });

  it("uses place wording inside squads and preserves the membership explanation", async () => {
    renderPage();
    await expandFolder("Game design");
    const row = (await screen.findByText("squad-leader")).closest("[role='row']") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Row actions" }));
    expect(await screen.findByText("Also place in folder...")).toBeTruthy();
    expect(screen.queryByText("Move to...")).toBeNull();
    await userEvent.click(screen.getByText("Also place in folder..."));
    await userEvent.click(await screen.findByRole("button", { name: "Design" }));
    expect(
      screen.getByText("Squad members stay in their squad folders; this only sets their custom folder placement."),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Place" }));
    await waitFor(() =>
      expect(apiMock.setAgentPlacement).toHaveBeenCalledWith("ws-1", "a-leader", "f-design"),
    );
  });

  it("keeps batch actions on Move wording even inside a squad", async () => {
    renderPage();
    await expandFolder("Game design");
    const row = (await screen.findByText("squad-leader")).closest("[role='row']") as HTMLElement;
    await userEvent.click(within(row).getByRole("checkbox", { name: "Select row" }));
    await userEvent.click(screen.getByRole("button", { name: "Move to folder" }));
    expect(await screen.findByRole("button", { name: "Move" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Place" })).toBeNull();
  });

  it("hides row moves and blocks a mixed-permission batch", async () => {
    renderPage();
    const otherRow = (await screen.findByText("other-agent")).closest("[role='row']") as HTMLElement;
    await userEvent.click(within(otherRow).getByRole("button", { name: "Row actions" }));
    await screen.findByText("Open in new tab");
    expect(screen.queryByText("Move to...")).toBeNull();

    const looseRow = screen.getByText("loose-agent").closest("[role='row']") as HTMLElement;
    await userEvent.click(within(looseRow).getByRole("checkbox", { name: "Select row" }));
    await userEvent.click(within(otherRow).getByRole("checkbox", { name: "Select row" }));
    expect(screen.getByRole("button", { name: "Move to folder" })).toBeDisabled();
    expect(screen.getByText("You don't have permission to move every selected agent.")).toBeTruthy();
  });
});

describe("AgentsPage URL and flat-view contracts", () => {
  it("keeps expansion local and navigates to clean agent and squad URLs", async () => {
    const { controller } = renderPage("/acme/agents?view=compact");
    await expandFolder("Game design");
    expect(controller.path).toBe("/acme/agents?view=compact");
    expect(controller.push).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByText("squad-leader"));
    expect(controller.path).toBe("/acme/agents/a-leader");
  });

  it("opens squad details from the virtual folder menu", async () => {
    const { controller } = renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Game design" }));
    await userEvent.click(await screen.findByText("Open squad"));
    expect(controller.path).toBe("/acme/squads/sq-game");
  });

  it("shows every squad and custom path in flat results without changing the URL", async () => {
    const { controller } = renderPage("/acme/agents?view=compact");
    const search = await screen.findByRole("textbox", { name: "Search agents" });
    await userEvent.type(search, "dual");
    expect(await screen.findByText("dual-agent")).toBeTruthy();
    expect(screen.getAllByText("Design / Research").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Game design").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Growth").length).toBeGreaterThan(0);
    expect(screen.getByText("+2")).toBeTruthy();
    expect(controller.path).toBe("/acme/agents?view=compact");
    const row = screen.getByText("dual-agent").closest("[role='row']") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Row actions" }));
    expect(await screen.findByText("Move to...")).toBeTruthy();
    expect(screen.queryByText("Also place in folder...")).toBeNull();
  });

  it("uses a flat list with path hints for archived agents", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "All agents" }));
    await userEvent.click(await screen.findByRole("menuitemradio", { name: /Archived agents/ }));
    expect(await screen.findByText("archived-agent")).toBeTruthy();
    expect(screen.getByText("Design")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Expand Design" })).toBeNull();
    expect(screen.queryByText("loose-agent")).toBeNull();
  });

  it("deduplicates multi-squad selection across tree and flat row keys", async () => {
    renderPage();
    await expandFolder("Game design");
    await expandFolder("Growth");
    const header = screen.getAllByRole("row")[0]!;
    await userEvent.click(within(header).getByRole("checkbox", { name: "Select all" }));
    expect(await screen.findByRole("toolbar", { name: "5 selected" })).toBeTruthy();

    const search = screen.getByRole("textbox", { name: "Search agents" });
    await userEvent.type(search, "dual");
    const flatRow = (await screen.findByText("dual-agent")).closest("[role='row']") as HTMLElement;
    expect(flatRow.getAttribute("data-row-id")).toBe("agent-root-a-both");
    expect(within(flatRow).getByRole("checkbox", { name: "Select row" })).toBeChecked();
    expect(screen.getByRole("toolbar", { name: "1 selected" })).toBeTruthy();
  });
});
