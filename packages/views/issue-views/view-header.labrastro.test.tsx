import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import type { Project } from "@multica/core/types";
import { myIssuesViewStore } from "@multica/core/issues/stores/my-issues-view-store";
import { ViewStoreProvider } from "@multica/core/issues/stores/view-store-context";
import { getIssueSurfaceViewStore } from "@multica/core/issues/stores/surface-view-store";
import { useIssueViewRenameStore } from "@multica/core/issue-views/rename-store";
import { useIssueViewEditStore } from "@multica/core/issue-views/edit-store";
import { NavigationProvider, type NavigationAdapter } from "../navigation";
import { renderWithI18n } from "../test/i18n";
import type { IssueSurfaceController } from "../issues/surface/use-issue-surface-controller";
import { IssueViewHeader } from "./view-header";

const viewer = vi.hoisted(() => ({ guest: false }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/permissions", () => ({ useCurrentMember: () => ({ role: viewer.guest ? "guest" : "member", isLoading: false }) }));
vi.mock("@multica/core/paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/paths")>();
  return { ...actual, useWorkspacePaths: () => actual.paths.workspace("acme") };
});
vi.mock("@multica/core/issue-views/use-active-view", () => ({
  useActiveIssueView: () => ({ activeView: null, setActive: vi.fn(), missing: false }),
}));
vi.mock("./use-view-actions", () => ({
  useIssueViewActions: () => ({
    sidebar: { isStarred: () => false, star: vi.fn(), unstar: vi.fn() },
    canManage: () => true,
    copyLink: vi.fn(), rename: vi.fn(), setVisibility: vi.fn(), save: vi.fn(), remove: vi.fn(), create: vi.fn(),
  }),
}));
vi.mock("../issues/components/filter-chips-bar", () => ({ useFilterChips: () => ({ chips: [] }), ChipSpan: () => null }));
vi.mock("../issues/components/issues-header", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../issues/components/issues-header")>()),
  IssueFilterMenu: ({ trigger, open }: { trigger: React.ReactNode; open?: boolean }) => <>{trigger}{open && <div role="menu" aria-label="Filter menu" />}</>,
}));

const adapter: NavigationAdapter = {
  pathname: "/acme/issues",
  searchParams: new URLSearchParams(),
  hash: "",
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  getShareableUrl: (path) => path,
};
const controller = {
  hasActiveFilters: false,
  isRefreshing: false,
  surfaceIssues: [],
  workingAgents: [],
  allowGantt: false,
  facetCountsExact: false,
  openCreateIssue: vi.fn(),
} as unknown as IssueSurfaceController;

function renderHeader(kind: "workspace" | "my" | "project", store: string, allowDag = false) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const base = kind === "project"
    ? { kind, project: { id: "project-1", title: "Project Alpha" } as Project }
    : { kind };
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <NavigationProvider value={adapter}>
        <ViewStoreProvider store={getIssueSurfaceViewStore(store)}>
          <IssueViewHeader controller={{ ...controller, allowDag }} base={base} tipAnchorScopeIssues={[]} />
        </ViewStoreProvider>
      </NavigationProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  setApiInstance({ listProperties: async () => ({ properties: [] }) } as unknown as ApiClient);
  useIssueViewRenameStore.setState({ target: null });
  useIssueViewEditStore.setState({ viewId: null });
  myIssuesViewStore.setState({ scope: "assigned" });
});

describe("IssueViewHeader DAG display", () => {
  it.each([
    { kind: "workspace", surface: "issues" },
    { kind: "project", surface: "project" },
  ] as const)("offers Graph from Display on the $surface base", async ({ kind }) => {
    renderHeader(kind, `header-dag-${kind}`, true);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Display" }));
    expect(await screen.findByRole("button", { name: "Graph" })).toHaveAttribute("title", "Dependency graph view");
  });

  it("omits Graph from Display on the my base", async () => {
    renderHeader("my", "header-dag-my");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Display" }));
    expect(screen.queryByRole("button", { name: "Graph" })).toBeNull();
  });
});
