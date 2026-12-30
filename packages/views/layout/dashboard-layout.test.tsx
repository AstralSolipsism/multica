// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@multica/core/paths", () => ({ useCurrentWorkspace: () => null }));
vi.mock("../projects/components/project-chat-activity", () => ({
  ProjectActivityProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("./preference-save-failure-toast", () => ({ PreferenceSaveFailureToast: () => null }));
vi.mock("./dashboard-guard", () => ({
  DashboardGuard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("../run-verification", () => ({ HeldRunsNotice: () => null }));
vi.mock("./bottom-bar", () => ({ AppBottomBar: () => null }));
vi.mock("@multica/ui/components/ui/sidebar", () => ({
  SidebarProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SidebarInset: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("./app-rail", () => ({ AppRail: () => null }));
vi.mock("./app-shell-context", () => ({
  useV1DocsTreeVisible: () => false,
  AppShellProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("./compact-nav-sheet", () => ({ CompactNavSheet: () => null }));
vi.mock("./route-data-prefetch", () => ({
  ShellRouteDataPrefetch: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("./space-panel", () => ({ SpacePanel: () => null }));
vi.mock("./global-shortcuts", () => ({ GlobalShortcuts: () => null }));
vi.mock("./navigation-progress", () => ({ NavigationProgress: () => null }));
vi.mock("./workspace-presence-prefetch", () => ({ WorkspacePresencePrefetch: () => null }));
vi.mock("../modals/registry", () => ({ ModalRegistry: () => <div data-testid="modals" /> }));
vi.mock("../onboarding", () => ({ SourceBackfillModal: () => <div data-testid="source-backfill-modal" /> }));
vi.mock("../billing/trial-notices", () => ({ WorkspaceTrialNotices: () => null }));
vi.mock("../you-should-know", () => ({
  YouShouldKnowProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="ysk-provider">{children}</div>
  ),
}));

import { DashboardLayout } from "./dashboard-layout";

describe("DashboardLayout", () => {
  it("keeps source backfill unmounted under the fork policy (OL-14)", () => {
    render(<DashboardLayout><div /></DashboardLayout>);
    expect(screen.queryByTestId("source-backfill-modal")).not.toBeInTheDocument();
  });

  it("mounts the You-should-know provider around the page only (OL-194)", () => {
    render(
      <DashboardLayout extra={<div data-testid="chat" />}>
        <div data-testid="page" />
      </DashboardLayout>,
    );
    const provider = screen.getByTestId("ysk-provider");
    expect(provider).toContainElement(screen.getByTestId("page"));
    expect(provider).not.toContainElement(screen.getByTestId("chat"));
    expect(provider).not.toContainElement(screen.getByTestId("modals"));
  });
});
