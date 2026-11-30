// @vitest-environment jsdom

import React, { useMemo, useState } from "react";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SkillSummary } from "@multica/core/types";
import type { SkillFolderTree } from "@multica/core/api/schemas";
import { renderWithI18n } from "../../test/i18n";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";

const mocks = vi.hoisted(() => ({
  skills: [] as SkillSummary[],
  folderTree: null as SkillFolderTree | null | undefined,
  currentUserId: "user-1",
  members: [] as { user_id: string; role: string }[],
  resetSearch: () => {},
  viewState: {
    sortField: "name",
    sortDirection: "asc" as string,
    hiddenColumns: [] as string[],
    filters: {
      usage: [] as string[],
      origins: [] as string[],
      agents: [] as string[],
      creators: [] as string[],
      labels: [] as string[],
    },
    toggleSort: vi.fn(),
    setSortField: vi.fn(),
    setSortDirection: vi.fn(),
    toggleColumn: vi.fn(),
    toggleFilter: vi.fn(),
    clearFilters: vi.fn(),
  },
}));

vi.mock("@tanstack/react-query", () => ({
  queryOptions: (options: unknown) => options,
  useQuery: (options: { queryKey?: readonly unknown[] }) => {
    const key = options.queryKey ?? [];
    if (key[0] === "skills") {
      return { data: mocks.skills, isLoading: false, error: null, refetch: vi.fn() };
    }
    if (key.includes("skill-folders")) {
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
    return { data: [], isLoading: false, error: null, refetch: vi.fn() };
  },
  useQueryClient: () => ({ invalidateQueries: vi.fn(), setQueryData: vi.fn() }),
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
        start: index * 48,
        end: (index + 1) * 48,
        size: 48,
      })),
    getTotalSize: () => count * 48,
  }),
}));

vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (state: unknown) => unknown) =>
    selector({ user: { id: mocks.currentUserId } }),
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/api")>()),
  api: {},
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@multica/core/paths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/paths")>()),
  useWorkspacePaths: () => ({
    skills: () => "/acme/skills",
    skillDetail: (id: string) => `/acme/skills/${id}`,
  }),
}));
vi.mock("@multica/core/workspace/queries", () => ({
  skillListOptions: () => ({ queryKey: ["skills"] }),
  agentListOptions: () => ({ queryKey: ["agents"] }),
  memberListOptions: () => ({ queryKey: ["members"] }),
  selectSkillAssignments: () => new Map(),
}));
vi.mock("@multica/core/skills/package-queries", () => ({
  skillFolderTreeOptions: () => ({ queryKey: ["workspaces", "ws-1", "skill-folders"] }),
  invalidateSkillPackageQueries: vi.fn(),
}));
vi.mock("@multica/core/runtimes", () => ({
  runtimeListOptions: () => ({ queryKey: ["runtimes"] }),
  runtimeDisplayLabel: () => "runtime",
}));
vi.mock("@multica/core/workspace/avatar-url", () => ({
  resolvePublicFileUrl: (url: string | null) => url,
}));
vi.mock("@multica/core/skills/stores", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/skills/stores")>();
  mocks.resetSearch = () => actual.useSkillsViewStore.setState({ search: "" });
  return {
    useSkillsViewStore: (selector: (state: unknown) => unknown) => {
      const search = actual.useSkillsViewStore((state) => state.search);
      return selector({
        ...mocks.viewState,
        search,
        setSearch: actual.useSkillsViewStore.getState().setSearch,
      });
    },
    DEFAULT_HIDDEN_COLUMNS: [],
  };
});
vi.mock("@multica/ui/components/common/actor-avatar", () => ({ ActorAvatar: () => null }));
vi.mock("@multica/ui/components/ui/skeleton", () => ({
  Skeleton: (props: Record<string, unknown>) => <div data-testid="skeleton" {...props} />,
}));
vi.mock("@multica/ui/components/ui/tooltip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/ui/components/ui/tooltip")>()),
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render }: { render: React.ReactNode }) => <>{render}</>,
  TooltipContent: () => null,
}));
vi.mock("./create-skill-dialog", () => ({ CreateSkillDialog: () => null }));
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
vi.mock("./skill-list-actions", () => ({
  SkillBatchToolbar: ({ rows }: { rows: { skill: { id: string } }[] }) => (
    <div data-testid="batch-selection">{rows.map((row) => row.skill.id).join(",")}</div>
  ),
  SkillRowActions: () => null,
}));
vi.mock("./package-import-dialog", () => ({ ImportPackageDialog: () => null }));
vi.mock("./package-rescan-dialog", () => ({
  RescanPackageDialog: () => <div data-testid="rescan-dialog" />,
}));
vi.mock("./package-remove-dialog", () => ({
  PackageRemoveDialog: ({ mode }: { mode: string }) => <div data-testid={`remove-dialog-${mode}`} />,
}));
vi.mock("./move-skills-dialog", () => ({ MoveSkillsDialog: () => null }));

import SkillsPage from "./skills-page";

function makeSkill(id: string, name: string): SkillSummary {
  return {
    id,
    workspace_id: "ws-1",
    name,
    description: "",
    config: {},
    created_by: "user-1",
    created_at: "2026-07-28T18:11:37Z",
    updated_at: "2026-07-28T18:14:40Z",
  };
}

const folderTree: SkillFolderTree = {
  folders: [
    {
      id: "f-eng",
      workspace_id: "ws-1",
      parent_id: null,
      name: "Engineering",
      package_id: "p1",
      package_path: "",
      created_at: "",
      updated_at: "",
    },
    {
      id: "f-eng-fe",
      workspace_id: "ws-1",
      parent_id: "f-eng",
      name: "Frontend",
      package_id: "p1",
      package_path: "frontend",
      created_at: "",
      updated_at: "",
    },
    {
      id: "f-design",
      workspace_id: "ws-1",
      parent_id: null,
      name: "Design",
      package_id: null,
      package_path: null,
      created_at: "",
      updated_at: "",
    },
    {
      id: "f-empty",
      workspace_id: "ws-1",
      parent_id: null,
      name: "Empty",
      package_id: null,
      package_path: null,
      created_at: "",
      updated_at: "",
    },
  ],
  placements: [
    { workspace_id: "ws-1", skill_id: "placed", folder_id: "f-eng-fe", package_id: "p1", source_path: "skills/placed" },
    { workspace_id: "ws-1", skill_id: "engineering", folder_id: "f-eng", package_id: "p1", source_path: "skills/engineering" },
    { workspace_id: "ws-1", skill_id: "design", folder_id: "f-design", package_id: null, source_path: null },
  ],
  packages: [
    {
      id: "p1",
      workspace_id: "ws-1",
      owner_repo: "o/r",
      subdirectory: "",
      source_url: "https://github.com/o/r/tree/main",
      ref: "main",
      root_folder_id: "f-eng",
      created_by: "user-1",
      revision: 1,
      candidates: [
        { path: "skills/placed", name: "placed", description: "" },
        { path: "skills/engineering", name: "engineering", description: "" },
        { path: "skills/frontend/gray", name: "gray-skill", description: "" },
      ],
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

function renderPage(initialPath = "/acme/skills") {
  const controller: NavController = {
    path: initialPath,
    push: vi.fn<(path: string) => void>(),
    replace: vi.fn<(path: string) => void>(),
    back: vi.fn<() => void>(),
  };
  const result = renderWithI18n(
    <NavigationHarness controller={controller} initialPath={initialPath}>
      <SkillsPage />
    </NavigationHarness>,
  );
  return { ...result, controller };
}

beforeEach(() => {
  mocks.resetSearch();
  vi.clearAllMocks();
  window.localStorage.clear();
  mocks.skills = [
    makeSkill("placed", "placed-skill"),
    makeSkill("engineering", "engineering-skill"),
    makeSkill("design", "design-skill"),
    makeSkill("loose", "loose-skill"),
  ];
  mocks.folderTree = folderTree;
  mocks.currentUserId = "user-1";
  mocks.members = [];
  for (const key of Object.keys(mocks.viewState.filters) as (keyof typeof mocks.viewState.filters)[]) {
    mocks.viewState.filters[key] = [];
  }
});

describe("SkillsPage source-package folders", () => {
  it("lists gray candidates after imported skills without links or managed-internal menus", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Expand Engineering" }));
    expect(screen.queryByRole("button", { name: "Actions for Frontend" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Expand Frontend" }));
    const gray = await screen.findByText("gray-skill");
    expect(gray.closest("[aria-disabled='true']")).toBeTruthy();
    expect(screen.getByText("Not imported")).toBeTruthy();
    expect(gray.closest("[data-row-link]")).toBeNull();
    const placed = screen.getByText("placed-skill").closest("[role='row']")!;
    expect(placed.compareDocumentPosition(gray.closest("[aria-disabled='true']")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps package-root actions distinct and offers no custom subfolder action", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Engineering" }));
    expect(await screen.findByText("Rescan")).toBeTruthy();
    expect(screen.queryByText("New subfolder")).toBeNull();
    await userEvent.click(screen.getByText("Rescan"));
    expect(await screen.findByTestId("rescan-dialog")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Actions for Engineering" }));
    await userEvent.click(await screen.findByText("Dissolve package"));
    expect(await screen.findByTestId("remove-dialog-dissolve")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Engineering" }));
    await userEvent.click(await screen.findByText("Delete package"));
    expect(await screen.findByTestId("remove-dialog-delete")).toBeTruthy();
  });

  it("disables all package actions for a non-importer without admin rights", async () => {
    mocks.currentUserId = "someone-else";
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Engineering" }));
    expect(await screen.findByText("Only the package importer or an admin can do this.")).toBeTruthy();
    for (const name of ["Rescan", "Rename", "Move", "Dissolve package", "Delete package"]) {
      expect(screen.getByText(name).closest("[data-disabled]")).toBeTruthy();
    }
  });

  it("enables package actions for an admin who did not import the package", async () => {
    mocks.currentUserId = "someone-else";
    mocks.members = [{ user_id: "someone-else", role: "admin" }];
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Engineering" }));
    expect(await screen.findByText("Rescan")).toBeTruthy();
    expect(screen.queryByText("Only the package importer or an admin can do this.")).toBeNull();
    for (const name of ["Rescan", "Rename", "Move", "Dissolve package", "Delete package"]) {
      expect(screen.getByText(name).closest("[data-disabled]")).toBeNull();
    }
  });

  it("counts only current-scope imported skills in package folders", async () => {
    mocks.skills = mocks.skills.map((skill) =>
      skill.id === "engineering" ? { ...skill, created_by: "user-2" } : skill,
    );
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: /All skills/ }));
    await userEvent.click(await screen.findByRole("menuitemradio", { name: /My skills/ }));
    const engineering = await screen.findByRole("button", { name: "Expand Engineering" });
    expect(engineering.textContent).toContain("1 skill");
    await userEvent.click(engineering);
    expect(screen.queryByText("engineering-skill")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Expand Frontend" }));
    expect(await screen.findByText("placed-skill")).toBeTruthy();
  });
});

describe("SkillsPage URL and flat-view contracts", () => {
  it("expands source folders without routing and opens clean skill URLs", async () => {
    const { controller } = renderPage("/acme/skills?view=compact");
    await userEvent.click(await screen.findByRole("button", { name: "Expand Engineering" }));
    expect(controller.path).toBe("/acme/skills?view=compact");
    expect(controller.push).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Expand Design" }));
    await userEvent.click(await screen.findByText("design-skill"));
    expect(controller.path).toBe("/acme/skills/design");
  });

  it("keeps descriptions beside source paths and excludes gray candidates from flat results", async () => {
    mocks.skills = mocks.skills.map((skill) =>
      skill.id === "placed" ? { ...skill, description: "Debug database locks" } : skill,
    );
    const { controller } = renderPage("/acme/skills?view=compact");
    await userEvent.type(screen.getByRole("textbox", { name: "Search skills" }), "database");
    expect(await screen.findByText("Results from all folders")).toBeTruthy();
    expect(screen.getByText("Debug database locks")).toBeTruthy();
    expect(screen.getByText("Engineering / Frontend")).toBeTruthy();
    expect(screen.queryByText("gray-skill")).toBeNull();
    expect(screen.queryByRole("button", { name: "Expand Engineering" })).toBeNull();
    expect(controller.path).toBe("/acme/skills?view=compact");
  });

  it("selects only visible imported skills, never gray candidates", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Expand all" }));
    const header = screen.getAllByRole("row")[0]!;
    await userEvent.click(within(header).getByRole("checkbox", { name: "Select all" }));
    const selected = screen.getByTestId("batch-selection").textContent!.split(",");
    expect(selected).toEqual(["design", "placed", "engineering", "loose"]);
    expect(selected).not.toContain("gray-skill");
    expect(new Set(selected).size).toBe(selected.length);
  });
});
