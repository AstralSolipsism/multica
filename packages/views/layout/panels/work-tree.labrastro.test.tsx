import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueViewPreference } from "@multica/core/api/schemas";
import { issueViewPreferenceOptions } from "@multica/core/issue-views/preferences";
import { buildIssueStatusCatalog } from "@multica/core/issue-statuses/queries";
import { issueTableFacetsOptions } from "@multica/core/issues/queries";
import { NO_PROJECT_FACET_KEY, noProjectCountRequest } from "@multica/core/issues/sidebar-list";
import { SIDEBAR_PROJECTS_SCOPE } from "@multica/core/issues/sidebar-project-prefs";
import {
  DEFAULT_SIDEBAR_ISSUE_SETTINGS, DEFAULT_SIDEBAR_PROJECT_SETTINGS, useSidebarTreeStore,
  type SidebarProjectSettings,
} from "@multica/core/issues/stores/sidebar-tree-store";
import type { Project } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import { ProjectsSection } from "./work-tree";

const apiMock = vi.hoisted(() => ({
  putIssueViewPreference: vi.fn(), getProjectEngineeringConfig: vi.fn(), listMembers: vi.fn(),
  updateProjectEngineering: vi.fn(),
}));
const navigationMock = vi.hoisted(() => ({ push: vi.fn() }));
const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock }));
vi.mock("@multica/core/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@multica/core/api")>()), api: apiMock }));
vi.mock("@multica/core/issues/stores/create-mode-store", () => ({ openCreateIssueWithPreference: vi.fn() }));
vi.mock("@multica/core/issue-statuses/hooks", () => ({ useIssueStatuses: () => buildIssueStatusCatalog([]) }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/auth", () => {
  const state = { user: { id: "u1" } };
  return {
    useAuthStore: Object.assign((selector?: (s: typeof state) => unknown) => selector ? selector(state) : state, { getState: () => state }),
  };
});
vi.mock("../../navigation", () => ({
  useWarmRoute: () => undefined, useIntentNavigate: () => vi.fn(),
  useNavigation: () => ({ getShareableUrl: (path: string) => `https://app.example${path}`, push: navigationMock.push }),
  AppLink: ({ children, href, newTabTitle: _newTabTitle, ...props }: { children: ReactNode; href: string; newTabTitle?: string } & React.ComponentProps<"a">) =>
    <a href={href} {...props}>{children}</a>,
}));
vi.mock("../../issues/components/status-icon", () => ({ StatusIcon: () => <span /> }));
vi.mock("@multica/ui/components/common/tooltip-hint", () => ({ TooltipHint: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock("@multica/core/paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/paths")>();
  return { ...actual, useWorkspacePaths: () => actual.paths.workspace("acme") };
});

const project = (id: string, title: string): Project => ({ id, title, icon: null, status: "in_progress", issue_count: 4, done_count: 1 }) as Project;
const PROJECTS = [project("p1", "Desktop"), project("p2", "Mobile"), project("p3", "Web")];
const savedPrefs = (prefs: Record<string, unknown>): IssueViewPreference => ({
  scope_type: "sidebar_projects", scope_id: "u1", updated_at: "2026-10-31T00:00:00Z",
  prefs: { hidden: [], order: [], ...prefs },
});
function renderSection(projectSettings: Partial<SidebarProjectSettings> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  qc.setQueryData(issueTableFacetsOptions("ws-1", noProjectCountRequest([])).queryKey, {
    query_fingerprint: "", total: 0,
    facets: [{ kind: "project", values: [{ key: "p1", count: 3 }, { key: NO_PROJECT_FACET_KEY, count: 7 }] }],
  });
  qc.setQueryData(issueViewPreferenceOptions("ws-1", SIDEBAR_PROJECTS_SCOPE).queryKey, savedPrefs({
    projects: { ...DEFAULT_SIDEBAR_PROJECT_SETTINGS, ordering: "name", ...projectSettings },
    issues: DEFAULT_SIDEBAR_ISSUE_SETTINGS, order: ["p9"],
  }));
  renderWithI18n(<QueryClientProvider client={qc}><ProjectsSection
    wsId="ws-1" userId="u1" pathname="/acme/issues" projects={PROJECTS} totalProjects={4}
    plainRowsLit activeIssueId={null} litSource={null} locatedSource={null}
  /></QueryClientProvider>);
}

beforeEach(() => {
  useSidebarTreeStore.setState({ expanded: [], projectsCollapsed: false });
  apiMock.putIssueViewPreference.mockReset();
  apiMock.getProjectEngineeringConfig.mockReset().mockResolvedValue({ engineering: { enabled: true }, chapters: [] });
  apiMock.listMembers.mockReset().mockResolvedValue([{ user_id: "u1", role: "member" }]);
  apiMock.updateProjectEngineering.mockReset().mockResolvedValue({ engineering: { enabled: true } });
  toastMock.error.mockReset();
  navigationMock.push.mockReset();
});

describe("ProjectsSection Labrastro engineering actions", () => {
  it("loads engineering only for an open project menu and opens its baseline", async () => {
    renderSection();
    expect(apiMock.getProjectEngineeringConfig).not.toHaveBeenCalled();
    fireEvent.contextMenu(screen.getByRole("link", { name: "Mobile" }), { clientX: 20, clientY: 40 });
    const item = await screen.findByRole("menuitem", { name: "Engineering" });
    expect(apiMock.getProjectEngineeringConfig).toHaveBeenCalledWith("ws-1", "p2");
    fireEvent.click(item);
    expect(navigationMock.push).toHaveBeenCalledWith("/acme/projects/p2?tab=wiki");
  });

  it("shows a disabled explanation instead of an empty menu while engineering loads", async () => {
    apiMock.getProjectEngineeringConfig.mockReturnValue(new Promise(() => {}));
    apiMock.listMembers.mockReturnValue(new Promise(() => {}));
    renderSection();
    fireEvent.contextMenu(screen.getByRole("link", { name: "Mobile" }), { clientX: 20, clientY: 40 });
    expect(await screen.findByRole("menuitem", { name: "Loading..." })).toHaveAttribute("aria-disabled", "true");
  });

  it("hides engineering actions from a member when the project has not enabled them", async () => {
    apiMock.getProjectEngineeringConfig.mockResolvedValue({ engineering: { enabled: false } });
    renderSection();
    fireEvent.contextMenu(screen.getByRole("link", { name: "Mobile" }), { clientX: 20, clientY: 40 });
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Loading..." })).not.toBeInTheDocument());
    expect(screen.queryByRole("menuitem", { name: "Engineering is not enabled" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Enable Engineering" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Engineering" })).not.toBeInTheDocument();
  });

  it("offers the enable entry to an administrator when engineering is disabled", async () => {
    apiMock.getProjectEngineeringConfig.mockResolvedValue({ engineering: { enabled: false } });
    apiMock.listMembers.mockResolvedValue([{ user_id: "u1", role: "admin" }]);
    renderSection();
    fireEvent.contextMenu(screen.getByRole("link", { name: "Mobile" }), { clientX: 20, clientY: 40 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Enable Engineering" }));
    await waitFor(() => expect(apiMock.updateProjectEngineering).toHaveBeenCalledWith("ws-1", "p2", { enabled: true }));
    expect(navigationMock.push).not.toHaveBeenCalled();
  });

  it("reports an administrator enable failure after the menu closes", async () => {
    apiMock.getProjectEngineeringConfig.mockResolvedValue({ engineering: { enabled: false } });
    apiMock.listMembers.mockResolvedValue([{ user_id: "u1", role: "admin" }]);
    apiMock.updateProjectEngineering.mockRejectedValue(new Error("offline"));
    renderSection();
    fireEvent.contextMenu(screen.getByRole("link", { name: "Mobile" }), { clientX: 20, clientY: 40 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Enable Engineering" }));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith("Your changes were not applied. Check your permission and try again."));
  });
});
