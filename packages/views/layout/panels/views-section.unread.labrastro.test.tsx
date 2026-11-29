import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import { useSidebarTreeStore } from "@multica/core/issues/stores/sidebar-tree-store";
import { viewSidebarSource } from "@multica/core/issues/sidebar-list";
import { useActiveIssueViewStore } from "@multica/core/issue-views/active-view-store";
import { renderWithI18n } from "../../test/i18n";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { SpacePanelOpenProvider } from "../space-panel-open-context";
import { ViewsSection } from "./views-section";
import type { IssueViewActions } from "../../issue-views/use-view-actions";

const actions = vi.hoisted(() => ({
  sidebar: { items: [] as unknown[], reorder: vi.fn(), unstar: vi.fn() },
  create: vi.fn(), remove: vi.fn(), canManage: () => true,
}));
vi.mock("../../issue-views/use-view-actions", () => ({ useIssueViewActions: () => actions }));
vi.mock("../../issue-views/delete-view-dialog", () => ({ DeleteViewDialog: () => null }));
vi.mock("@dnd-kit/core", () => ({
  DndContext: ({ children }: { children: ReactNode }) => <>{children}</>, PointerSensor: vi.fn(),
  closestCenter: vi.fn(), useSensor: vi.fn(), useSensors: vi.fn(),
}));
vi.mock("@dnd-kit/sortable", () => ({
  SortableContext: ({ children }: { children: ReactNode }) => <>{children}</>,
  useSortable: () => ({ listeners: {}, setNodeRef: vi.fn(), setActivatorNodeRef: vi.fn() }),
  verticalListSortingStrategy: vi.fn(), arrayMove: vi.fn(),
}));
vi.mock("@multica/ui/components/common/tooltip-hint", () => ({ TooltipHint: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock("@multica/core/paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/paths")>();
  return { ...actual, useWorkspacePaths: () => actual.paths.workspace("acme") };
});
vi.mock("@multica/core/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/hooks")>()), useWorkspaceId: () => "ws-1",
}));

const adapter: NavigationAdapter = {
  push: vi.fn(), replace: vi.fn(), back: vi.fn(), pathname: "/acme/issues",
  searchParams: new URLSearchParams(), hash: "", getShareableUrl: (path) => path,
};
const UNREAD_VIEW = {
  id: "v1", name: "Mine unread", scope_type: "workspace", scope_id: null, scope_variant: null,
  query: { unreadFilter: true }, display: {},
};
let listIssueUnread: ReturnType<typeof vi.fn>;
beforeEach(() => {
  listIssueUnread = vi.fn();
  setApiInstance({
    listIssueUnread,
    listIssueTableRows: vi.fn(async () => ({ rows: [], total: 0, next_cursor: null, query_fingerprint: "fp", group_key: null, parent_id: null })),
    listIssueTableFacets: vi.fn(async () => ({ query_fingerprint: "fp", total: 0, facets: [] })),
    listIssueStatuses: vi.fn(async () => ({ statuses: [], categories: [], total: 0 })),
    getWorkspaceWorkingAgents: vi.fn(async () => []), listIssueViews: vi.fn(async () => []),
    getIssueViewPreference: vi.fn(() => new Promise(() => {})),
  } as unknown as ApiClient);
  useActiveIssueViewStore.setState({ active: {} });
  actions.sidebar.items = [{ id: "view:v1", kind: "view", view: UNREAD_VIEW }];
  useSidebarTreeStore.setState({ viewsCollapsed: false, expanded: [viewSidebarSource("v1")] });
});

describe("ViewsSection Labrastro unread query gating", () => {
  it("reads no unread list while the space panel is collapsed", async () => {
    listIssueUnread.mockResolvedValue([{ issue_id: "issue-1", outcome: "manual", agent_id: null, created_at: "2026-01-01T00:00:00Z" }]);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let open = false;
    const tree = () => (
      <QueryClientProvider client={qc}><NavigationProvider value={adapter}><SpacePanelOpenProvider open={open}>
        <ViewsSection wsId="ws-1" pathname="/acme/issues" plainRowsLit issueInAllIssues={false} activeIssueId={null} litSource={null} actions={actions as unknown as IssueViewActions} />
      </SpacePanelOpenProvider></NavigationProvider></QueryClientProvider>
    );
    const view = renderWithI18n(tree());
    await screen.findByRole("link", { name: /^Mine unread/ });
    expect(listIssueUnread).not.toHaveBeenCalled();
    open = true;
    view.rerender(tree());
    await waitFor(() => expect(listIssueUnread).toHaveBeenCalled());
  });
});
