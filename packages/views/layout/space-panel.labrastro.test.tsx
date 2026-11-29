import { act, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarProvider, useSidebar } from "@multica/ui/components/ui/sidebar";
import { renderWithI18n } from "../test/i18n";
import { AppShellProvider, useAppShell } from "./app-shell-context";
import { SpacePanel } from "./space-panel";
import { useSpacePanelOpen } from "./space-panel-open-context";

vi.mock("@multica/core/paths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/paths")>()), useCurrentWorkspace: () => null,
}));
vi.mock("@multica/core/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/permissions")>()), useIsGuest: () => false,
}));
vi.mock("../navigation", () => ({ useNavigation: () => ({ pathname: "/acme/issues" }) }));
vi.mock("./panels/work-panel", () => ({ WorkPanel: () => <div />, KeptRowsRelease: () => null }));
vi.mock("./panels/team-panel", () => ({
  TeamPanel: () => {
    const open = useSpacePanelOpen();
    return <div data-testid="team-panel" data-open={open} />;
  },
}));
vi.mock("./panels/autopilots-panel", () => ({ AutopilotsPanel: () => <div /> }));
vi.mock("./panels/list-space-peeks", () => ({ ChatPeek: () => <div /> }));

let shell: ReturnType<typeof useAppShell> = null;
let sidebar: ReturnType<typeof useSidebar> | null = null;
function Reader() {
  shell = useAppShell();
  sidebar = useSidebar();
  return null;
}
function renderPanel() {
  return renderWithI18n(<SidebarProvider><AppShellProvider><Reader /><SpacePanel /></AppShellProvider></SidebarProvider>);
}
beforeEach(() => localStorage.clear());

describe("SpacePanel Labrastro query gating", () => {
  it("enables queries in a peek shown while the sidebar is collapsed", () => {
    vi.useFakeTimers();
    try {
      renderPanel();
      act(() => sidebar!.setOpen(false));
      act(() => shell!.requestPeek("team"));
      act(() => vi.advanceTimersByTime(200));
      expect(screen.getByTestId("team-panel")).toHaveAttribute("data-open", "true");
    } finally {
      vi.useRealTimers();
    }
  });
});
