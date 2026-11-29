import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import { projectKeys } from "@multica/core/projects/queries";
import { useModalStore } from "@multica/core/modals";
import type { Project } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { useProjectTabStore } from "@multica/core/projects/tab-store";
import { ProjectDetail } from "./project-detail";

const mocks = vi.hoisted(() => ({
  role: "admin",
  engineering: null as null | { engineering?: { enabled?: boolean } },
  copyText: vi.fn(), copyTextAndHtml: vi.fn(), deleteProject: vi.fn(), getProject: vi.fn(),
  getProjectMembers: vi.fn(), getProjectSubscription: vi.fn(), setProjectSubscription: vi.fn(),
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
  memberListOptions: () => ({ queryKey: ["members"], queryFn: async () => [{ user_id: "user-1", name: "User One", role: mocks.role }] }),
  agentListOptions: () => ({ queryKey: ["agents"], queryFn: async () => [] }),
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace-1" }));
vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) => selector({ user: { id: "user-1" } }),
}));
vi.mock("@multica/core/chat", () => ({
  useRecentContextStore: (selector: (state: { recordVisit: typeof mocks.recordVisit }) => unknown) => selector({ recordVisit: mocks.recordVisit }),
}));
vi.mock("@multica/core/paths", () => ({
  useWorkspacePaths: () => ({
    projects: () => "/test-workspace/projects",
    projectEngineering: (id: string) => `/test-workspace/projects/${id}/engineering`,
  }),
}));
vi.mock("@multica/core/workspace/hooks", () => ({ useActorName: () => ({ getActorName: () => "User One" }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("react-resizable-panels", () => ({
  useDefaultLayout: () => ({ defaultLayout: undefined, onLayoutChanged: vi.fn() }),
  usePanelRef: () => ({ current: { isCollapsed: () => false, expand: vi.fn(), collapse: vi.fn() } }),
}));
vi.mock("@multica/ui/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@multica/ui/components/common/emoji-picker", () => ({ EmojiPicker: () => null }));
vi.mock("@multica/ui/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>, ResizableHandle: () => null,
}));
vi.mock("@multica/ui/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ render }: { render: React.ReactNode }) => <>{render}</>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onClick, disabled }: { children: React.ReactNode; onClick?: () => void; disabled?: boolean }) =>
    <button type="button" onClick={onClick} disabled={disabled}>{children}</button>,
  DropdownMenuSeparator: () => <hr />,
}));
vi.mock("@multica/ui/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render }: { render: React.ReactNode }) => <>{render}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@multica/ui/components/ui/sheet", () => ({
  Sheet: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SheetContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../editor", () => ({
  TitleEditor: ({ defaultValue }: { defaultValue: string }) => <div>{defaultValue}</div>,
  ContentEditor: () => <div />, ReadonlyContent: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock("../../common/actor-avatar", () => ({ ActorAvatar: () => null }));
vi.mock("../../issues/components/priority-icon", () => ({ PriorityIcon: () => null }));
vi.mock("./project-resources-section", () => ({ ProjectResourcesSection: () => <div /> }));
vi.mock("./project-insights", () => ({ ProjectInsights: () => <div /> }));
vi.mock("./project-activity", () => ({ ProjectActivityPage: () => <div /> }));
vi.mock("./project-start-date-picker", () => ({ ProjectStartDatePicker: () => null }));
vi.mock("./project-due-date-picker", () => ({ ProjectDueDatePicker: () => null }));
vi.mock("../../issues/surface/issue-surface", () => ({
  IssueSurface: ({ renderHeader }: { renderHeader?: (ctx: { controller: unknown }) => React.ReactNode }) => <>{renderHeader?.({ controller: {} })}</>,
}));
vi.mock("../../issue-views/view-header", () => ({
  IssueViewHeader: ({ baseMenu, afterTitle, trailing }: { baseMenu?: React.ReactNode; afterTitle?: React.ReactNode; trailing?: React.ReactNode }) =>
    <header>{baseMenu}{afterTitle}{trailing}</header>,
}));
vi.mock("../../layout/animated-right-sidebar", () => ({
  AnimatedRightSidebar: ({ children }: { children: React.ReactNode }) => <aside>{children}</aside>,
  getAnimatedRightSidebarInitialOpen: (defaultOpen: boolean) => defaultOpen,
  rightSidebarPanelMotionProps: {}, useRightSidebarShortcut: vi.fn(),
  useAnimatedRightSidebarState: (initialOpen: boolean) => ({
    open: initialOpen, visualOpen: initialOpen, motionEnabled: false,
    beginToggle: vi.fn(), handleResize: vi.fn(),
  }),
}));

const PROJECT: Project = {
  id: "project-1", workspace_id: "workspace-1", title: "Launch Plan", description: null,
  icon: null, status: "in_progress", priority: "high", lead_type: null, lead_id: null,
  start_date: null, due_date: null, created_at: "2026-06-01T00:00:00Z", updated_at: "2026-06-01T00:00:00Z",
  issue_count: 3, done_count: 1, resource_count: 0,
};
let qc: QueryClient;
function renderProjectDetail(search = "") {
  qc.setQueryData(projectKeys.engineeringConfig("workspace-1", PROJECT.id), mocks.engineering);
  qc.setQueryData(["members"], [{ user_id: "user-1", name: "User One", role: mocks.role }]);
  const adapter: NavigationAdapter = {
    push: mocks.push, replace: mocks.replace, back: vi.fn(), pathname: "/test-workspace/projects/project-1",
    searchParams: new URLSearchParams(search), hash: "", getShareableUrl: mocks.getShareableUrl,
  };
  return renderWithI18n(<QueryClientProvider client={qc}><NavigationProvider value={adapter}><ProjectDetail projectId={PROJECT.id} /></NavigationProvider></QueryClientProvider>);
}

beforeEach(() => {
  mocks.role = "admin";
  mocks.engineering = null;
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
  setApiInstance({
    deleteProject: mocks.deleteProject, getProject: mocks.getProject, getProjectMembers: mocks.getProjectMembers,
    getProjectSubscription: mocks.getProjectSubscription, setProjectSubscription: mocks.setProjectSubscription,
  } as unknown as ApiClient);
  useProjectTabStore.setState({ lastTab: {} });
});
afterEach(() => { qc.clear(); useModalStore.getState().close(); });

describe("ProjectDetail engineering entry", () => {
  it("links to the project engineering overview when explicitly enabled", () => {
    mocks.engineering = { engineering: { enabled: true } };
    renderProjectDetail();
    expect(screen.getByRole("link", { name: "Engineering" })).toHaveAttribute("href", "/test-workspace/projects/project-1/engineering");
  });
  it("keeps the engineering entry on the Issues header", () => {
    mocks.engineering = { engineering: { enabled: true } };
    renderProjectDetail("tab=issues");
    expect(screen.getByRole("link", { name: "Engineering" })).toHaveAttribute("href", "/test-workspace/projects/project-1/engineering");
  });
  it("offers admins an enable entry when engineering is disabled", () => {
    mocks.engineering = { engineering: { enabled: false } };
    renderProjectDetail();
    expect(screen.queryByRole("link", { name: "Engineering" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Enable Engineering" })).toHaveAttribute("href", "/test-workspace/projects/project-1/engineering");
    expect(screen.getByRole("tab", { name: "Overview" })).toBeInTheDocument();
  });
  it("hides the enable entry from regular members", () => {
    mocks.role = "member";
    mocks.engineering = { engineering: { enabled: false } };
    renderProjectDetail();
    expect(screen.queryByRole("link", { name: "Enable Engineering" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Overview" })).toBeInTheDocument();
  });
  it.each([null, {}])("keeps the existing project UI for a null or malformed engineering response", (engineering) => {
    mocks.engineering = engineering;
    renderProjectDetail();
    expect(screen.queryByRole("link", { name: "Engineering" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Overview" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy link" })).toBeInTheDocument();
  });
});
