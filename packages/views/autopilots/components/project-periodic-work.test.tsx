import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { EMPTY_AUTOPILOT_FILTERS, useAutopilotsViewStore } from "@multica/core/autopilots/stores";
import { configStore } from "@multica/core/config";
import type { WorkspaceWikiCheckItem } from "@multica/core/projects/queries";
import type { Autopilot, Project } from "@multica/core/types";
import { NavigationProvider } from "../../navigation";
import { renderWithI18n } from "../../test/i18n";
import { AutopilotsPage } from "./autopilots-page";

const mockV1Enabled = vi.hoisted(() => ({ current: false }));

vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/api")>()),
  api: {
    listAutopilots: vi.fn(),
    listProjects: vi.fn(),
    listWorkspaceWikiChecks: vi.fn(),
    getAutopilotQuotaUsage: vi.fn(),
    getWorkspaceSubscriptionSummary: vi.fn(),
    updateAutopilot: vi.fn(),
    triggerAutopilot: vi.fn(),
    updateProject: vi.fn(),
    runProjectCheckin: vi.fn(),
    listMembers: vi.fn(async () => []),
    listWorkspaces: vi.fn(async () => []),
  },
}));
vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (s: { user: { id: string } | null }) => unknown) =>
    selector({ user: { id: "user-1" } }),
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
vi.mock("@multica/core/paths", async (importOriginal) => {
  const original = await importOriginal<typeof import("@multica/core/paths")>();
  return {
    ...original,
    useCurrentWorkspace: () => ({ id: "ws", settings: {} }),
    useWorkspacePaths: () => original.paths.workspace("ws"),
  };
});
vi.mock("../../layout/app-shell-context", () => ({
  useAppShell: () => ({ v1Enabled: mockV1Enabled.current }),
}));
vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({
    getActorName: (_type: string, id: string) =>
      ({ "agent-atlas": "Atlas", "agent-nova": "Nova" })[id] ?? id,
  }),
}));
vi.mock("../../common/actor-avatar", () => ({ ActorAvatar: () => null }));
vi.mock("./autopilot-list-actions", () => ({
  AutopilotBatchToolbar: () => null,
  AutopilotRowActions: () => null,
}));
vi.mock("./autopilot-dialog", () => ({
  AutopilotDialog: () => <div role="dialog">Create</div>,
}));
vi.mock("./automation-silence-sheet", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./automation-silence-sheet")>()),
  WorkspaceQuietHoursPopover: () => null,
}));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        start: index * 44,
        end: (index + 1) * 44,
        size: 44,
      })),
    getTotalSize: () => count * 44,
  }),
}));

function makeCheckinProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "proj-lead",
    title: "Spring Release",
    archived_at: null,
    status: "in_progress",
    lead_agent_id: "agent-atlas",
    chat_session_id: "sess-1",
    chat_session_owner_id: "user-1",
    checkin_enabled: true,
    checkin_interval_seconds: 14400,
    checkin_next_at: "2099-01-01T12:00:00Z",
    checkin_quiet_hours: null,
    ...overrides,
  } as unknown as Project;
}

function makeAutopilot(overrides: Partial<Autopilot> = {}): Autopilot {
  return {
    id: "auto-1",
    title: "Daily Digest",
    status: "active",
    workspace_id: "ws",
    description: "",
    assignee_type: "agent",
    assignee_id: "agent-atlas",
    execution_mode: "run_only",
    created_by_type: "member",
    created_by_id: "user-1",
    trigger_kinds: ["schedule"],
    last_run_at: null,
    next_run_at: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  } as unknown as Autopilot;
}

function makeWikiCheck(overrides: Partial<WorkspaceWikiCheckItem> = {}): WorkspaceWikiCheckItem {
  return {
    project_id: "proj-wiki-1",
    project_title: "Glyphaera",
    project_icon: null,
    wiki_agent_id: "agent-nova",
    binding_epoch: 2,
    checkin_enabled: false,
    checkin_interval_seconds: 14400,
    last_checked_at: "2027-01-02T08:32:00Z",
    check_task_id: null,
    failures: 0,
    needs_attention: false,
    can_manage: true,
    latest_check: null,
    ...overrides,
  };
}

let lastNavPath = "";

function mount(v1Enabled: boolean) {
  mockV1Enabled.current = v1Enabled;
  lastNavPath = "/ws/autopilots";
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Harness() {
    const [path, setPath] = useState("/ws/autopilots");
    lastNavPath = path;
    const url = new URL(path, "https://example.test");
    return (
      <NavigationProvider
        value={{
          pathname: url.pathname,
          searchParams: url.searchParams,
          hash: "",
          push: setPath,
          replace: setPath,
          back: () => {},
          getShareableUrl: (v) => v,
        }}
      >
        <AutopilotsPage />
      </NavigationProvider>
    );
  }
  return renderWithI18n(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  configStore.getState().setFeatureFlags({});
  useAutopilotsViewStore.setState({ scope: "all", filters: EMPTY_AUTOPILOT_FILTERS });
  vi.mocked(api.getAutopilotQuotaUsage).mockRejectedValue(new Error("offline"));
  vi.mocked(api.listAutopilots).mockResolvedValue({ autopilots: [], total: 0 });
  vi.mocked(api.listProjects).mockResolvedValue({ projects: [], total: 0 });
  vi.mocked(api.listWorkspaceWikiChecks).mockResolvedValue({ items: [] });
});

describe("Project periodic work in Automation (1.0 & Classic)", () => {
  it("shows Wiki checks and Lead check-in in 1.0 even when there are no ordinary autopilots, with zero writes", async () => {
    vi.mocked(api.listProjects).mockResolvedValue({ projects: [makeCheckinProject()], total: 1 });
    vi.mocked(api.listWorkspaceWikiChecks).mockResolvedValue({
      items: [
        makeWikiCheck({
          project_id: "w-uninvestigated",
          project_title: "No Run Yet",
          can_manage: false,
          checkin_enabled: false,
          latest_check: null,
        }),
        makeWikiCheck({
          project_id: "w-failed",
          project_title: "Paused Check",
          can_manage: true,
          failures: 3,
          needs_attention: true,
          latest_check: {
            task_id: "t-f",
            input_id: "i-f",
            status: "failed",
            attempt: 3,
            created_at: "2027-01-02T08:15:00Z",
            sources: ["rules#BR-4@v3"],
            conclusion: "",
          },
        }),
        makeWikiCheck({
          project_id: "w-done",
          project_title: "Verified Check",
          can_manage: true,
          checkin_enabled: true,
          checkin_interval_seconds: 3600,
          latest_check: {
            task_id: "t-c",
            input_id: "i-c",
            status: "completed",
            attempt: 1,
            created_at: "2027-01-02T08:10:00Z",
            sources: ["rules#BR-4@v2"],
            conclusion: "Stale reference in delivery doc.",
          },
        }),
      ],
    });

    mount(true);

    expect(await screen.findByText("Spring Release")).toBeVisible();
    expect(screen.queryByText("Let agents start work on their own")).toBeNull();

    const checkinLink = screen.getByRole("link", { name: "Spring Release" });
    expect(checkinLink).toHaveAttribute("href", "/ws/projects/proj-lead?tab=chat&checkin=1");

    const wikiSection = screen.getByRole("region", { name: "Project Wiki checks 3" });
    expect(within(wikiSection).getByText("No agent investigation yet · does not mean no issues")).toBeVisible();
    expect(within(wikiSection).getByText("Stale reference in delivery doc.")).toBeVisible();
    expect(within(wikiSection).getAllByText("Nova")).toHaveLength(3);

    // Read-only Wiki row hides Manage settings in both inline actions and row menu.
    const readOnlyRow = within(wikiSection).getByRole("link", { name: "No Run Yet" }).closest('[data-slot="automation-row"]') as HTMLElement;
    expect(within(readOnlyRow).queryByRole("button", { name: "Manage settings" })).toBeNull();
    await userEvent.click(within(readOnlyRow).getByRole("button", { name: "Autopilot actions" }));
    const readOnlyMenu = await screen.findByRole("menu");
    expect(within(readOnlyMenu).getByRole("menuitem", { name: "View records" })).toBeVisible();
    expect(within(readOnlyMenu).queryByRole("menuitem", { name: "Manage settings" })).toBeNull();
    await userEvent.keyboard("{Escape}");

    // Manageable Wiki row exposes Manage settings in both inline actions and row menu.
    const manageableRow = within(wikiSection).getByRole("link", { name: "Verified Check" }).closest('[data-slot="automation-row"]') as HTMLElement;
    expect(within(manageableRow).getByRole("link", { name: "Verified Check" })).toHaveAttribute(
      "href",
      "/ws/projects/w-done?tab=wiki&wiki_records=1",
    );
    await userEvent.click(within(manageableRow).getByRole("button", { name: "Autopilot actions" }));
    const manageableMenu = await screen.findByRole("menu");
    expect(within(manageableMenu).getByRole("menuitem", { name: "Manage settings" })).toBeVisible();
    await userEvent.click(within(manageableMenu).getByRole("menuitem", { name: "Manage settings" }));
    expect(lastNavPath).toBe("/ws/projects/w-done?tab=overview&engineering_settings=1");

    expect(api.updateAutopilot).not.toHaveBeenCalled();
    expect(api.triggerAutopilot).not.toHaveBeenCalled();
    expect(api.updateProject).not.toHaveBeenCalled();
    expect(api.runProjectCheckin).not.toHaveBeenCalled();
  });

  it("shows project periodic work in Classic layout without falling into empty intro or polluting counts", async () => {
    vi.mocked(api.listProjects).mockResolvedValue({ projects: [makeCheckinProject()], total: 1 });
    vi.mocked(api.listWorkspaceWikiChecks).mockResolvedValue({
      items: [makeWikiCheck({ project_title: "Atlas Spec", wiki_agent_id: "agent-nova" })],
    });

    mount(false);

    expect(await screen.findByText("Spring Release")).toBeVisible();
    expect(screen.getByText("Atlas Spec")).toBeVisible();
    expect(screen.queryByText("Let agents start work on their own")).toBeNull();
    expect(screen.getByRole("region", { name: "My project check-ins 1" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Project Wiki checks 1" })).toBeVisible();
  });

  it("keeps ordinary autopilots and project periodic work separate in Classic layout", async () => {
    vi.mocked(api.listAutopilots).mockResolvedValue({
      autopilots: [makeAutopilot()],
      total: 1,
    });
    vi.mocked(api.listProjects).mockResolvedValue({ projects: [makeCheckinProject()], total: 1 });
    vi.mocked(api.listWorkspaceWikiChecks).mockResolvedValue({
      items: [makeWikiCheck({ project_title: "Wiki Watcher" })],
    });

    mount(false);

    expect(await screen.findByText("Daily Digest")).toBeVisible();
    expect(screen.getByText("Spring Release")).toBeVisible();
    expect(screen.getByText("Wiki Watcher")).toBeVisible();
    expect(screen.getByRole("region", { name: "Project Wiki checks 1" })).toBeVisible();
  });

  it.each([false, true])("keeps native J shortcut and scroll root on Classic list when wiki=%s", async (withWiki) => {
    vi.mocked(api.listAutopilots).mockResolvedValue({
      autopilots: [makeAutopilot()],
      total: 1,
    });
    vi.mocked(api.listWorkspaceWikiChecks).mockResolvedValue({ items: withWiki ? [makeWikiCheck()] : [] });

    mount(false);
    await screen.findByText("Daily Digest");
    if (withWiki) await screen.findByText("Glyphaera");

    const grid = screen.getByRole("grid");
    Object.defineProperty(grid, "getClientRects", { value: () => [grid.getBoundingClientRect()] });
    expect(document.activeElement).toBe(document.body);
    await userEvent.keyboard("j");
    expect(document.activeElement).toBe(grid);
    expect(grid.closest("[data-tab-scroll-root]")).not.toBeNull();
  });

  it("accumulates assignee and schedule filter counts across autopilots and project periodic work", async () => {
    vi.mocked(api.listAutopilots).mockResolvedValue({
      autopilots: [makeAutopilot({ id: "auto-nova", title: "Nova Digest", assignee_id: "agent-nova" })],
      total: 1,
    });
    vi.mocked(api.listProjects).mockResolvedValue({
      projects: [
        makeCheckinProject({ id: "proj-atlas-1", title: "Atlas 1", lead_agent_id: "agent-atlas" }),
        makeCheckinProject({ id: "proj-atlas-2", title: "Atlas 2", lead_agent_id: "agent-atlas" }),
      ],
      total: 2,
    });
    vi.mocked(api.listWorkspaceWikiChecks).mockResolvedValue({
      items: [
        makeWikiCheck({ project_id: "w-1", project_title: "W1", wiki_agent_id: "agent-nova" }),
        makeWikiCheck({ project_id: "w-2", project_title: "W2", wiki_agent_id: "agent-nova" }),
        makeWikiCheck({ project_id: "w-3", project_title: "W3", wiki_agent_id: "agent-nova" }),
      ],
    });

    mount(true);
    expect(await screen.findByText("W1")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    await userEvent.hover(await screen.findByRole("menuitem", { name: "Assignee" }));
    const novaItem = await screen.findByRole("menuitemcheckbox", { name: (label) => label.startsWith("Nova") });
    const atlasItem = await screen.findByRole("menuitemcheckbox", { name: (label) => label.startsWith("Atlas") });
    expect(novaItem).toHaveTextContent("4");
    expect(atlasItem).toHaveTextContent("2");

    await userEvent.keyboard("{Escape}{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    await userEvent.hover(await screen.findByRole("menuitem", { name: "Trigger" }));
    const scheduleItem = await screen.findByRole("menuitemcheckbox", { name: (label) => label.startsWith("Schedule") });
    expect(scheduleItem).toHaveTextContent("6");
  });

  it("shows error state with retry when workspace wiki checks fail to load", async () => {
    vi.mocked(api.listWorkspaceWikiChecks)
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ items: [makeWikiCheck({ project_id: "w-retry", project_title: "Recovered Check" })] });

    mount(true);

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Couldn’t load project Wiki checks.")).toBeVisible();
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Recovered Check")).toBeVisible();
  });

  it("waits for deferred project sources without flashing intro or empty states", async () => {
    let resolveProjects!: (v: { projects: Project[]; total: number }) => void;
    let resolveWiki!: (v: { items: WorkspaceWikiCheckItem[] }) => void;
    vi.mocked(api.listProjects).mockReturnValueOnce(new Promise((r) => { resolveProjects = r; }));
    vi.mocked(api.listWorkspaceWikiChecks).mockReturnValueOnce(new Promise((r) => { resolveWiki = r; }));

    mount(false);
    expect(await screen.findByLabelText("Loading routines...")).toBeVisible();
    expect(screen.queryByText("Let agents start work on their own")).toBeNull();
    expect(screen.queryByText("No autopilots match your filters")).toBeNull();

    resolveProjects({ projects: [makeCheckinProject()], total: 1 });
    resolveWiki({ items: [] });
    expect(await screen.findByText("Spring Release")).toBeVisible();
  });

  it("shows Lead check-ins error with retry in both 1.0 and Classic when listProjects fails", async () => {
    for (const v1 of [true, false]) {
      vi.clearAllMocks();
      vi.mocked(api.getAutopilotQuotaUsage).mockRejectedValue(new Error("offline"));
      vi.mocked(api.listAutopilots).mockResolvedValue({ autopilots: [], total: 0 });
      vi.mocked(api.listWorkspaceWikiChecks).mockResolvedValue({ items: [] });
      vi.mocked(api.listProjects)
        .mockRejectedValueOnce(new Error("projects down"))
        .mockResolvedValueOnce({ projects: [makeCheckinProject({ id: "proj-retry", title: "Recovered Checkin" })], total: 1 });

      const { unmount } = mount(v1);
      const alert = await screen.findByRole("alert");
      expect(within(alert).getByText("Couldn’t load project check-ins.")).toBeVisible();
      expect(screen.queryByText("Let agents start work on their own")).toBeNull();
      expect(screen.queryByText("No routines match your filters")).toBeNull();
      expect(screen.queryByText("No autopilots match your filters")).toBeNull();

      await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
      expect(await screen.findByText("Recovered Checkin")).toBeVisible();
      unmount();
    }
  });

  it("polls active Wiki checks and refreshes completed, failed, and scan-only updates while open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const scanT1 = "2027-01-02T08:32:00Z";
      const scanT2 = "2027-01-02T09:00:00Z";
      vi.mocked(api.listWorkspaceWikiChecks)
        .mockResolvedValueOnce({
          items: [
            makeWikiCheck({
              project_id: "w-run",
              project_title: "Live Check",
              last_checked_at: scanT1,
              latest_check: {
                task_id: "t-1",
                input_id: "i-1",
                status: "running",
                attempt: 1,
                created_at: scanT1,
                sources: ["rules#BR-4@v1"],
                conclusion: "",
              },
            }),
          ],
        })
        .mockResolvedValueOnce({
          items: [
            makeWikiCheck({
              project_id: "w-run",
              project_title: "Live Check",
              last_checked_at: scanT1,
              latest_check: {
                task_id: "t-1",
                input_id: "i-1",
                status: "completed",
                attempt: 1,
                created_at: scanT1,
                sources: ["rules#BR-4@v1"],
                conclusion: "Fresh conclusion arrived.",
              },
            }),
          ],
        })
        .mockResolvedValue({
          items: [
            makeWikiCheck({
              project_id: "w-run",
              project_title: "Live Check",
              last_checked_at: scanT2,
              latest_check: {
                task_id: "t-2",
                input_id: "i-2",
                status: "failed",
                attempt: 1,
                created_at: scanT2,
                sources: ["rules#BR-4@v2"],
                conclusion: "",
              },
            }),
          ],
        });

      mount(true);
      expect(await screen.findByText("Live Check")).toBeVisible();
      expect(screen.getByText("Investigating...")).toBeVisible();
      const formatScan = (iso: string) =>
        new Date(iso).toLocaleString("en-US", {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        });
      expect(screen.getByText(formatScan(scanT1))).toBeVisible();

      // Active poll (2s): running -> completed with conclusion preview.
      await vi.advanceTimersByTimeAsync(2_100);
      expect(await screen.findByText("Fresh conclusion arrived.")).toBeVisible();

      // Idle poll (15s): picks up scan-only timestamp and failed status without conclusion.
      await vi.advanceTimersByTimeAsync(15_100);
      expect(await screen.findByText("Failed")).toBeVisible();
      expect(screen.getByText(formatScan(scanT2))).toBeVisible();
      expect(screen.queryByText("Fresh conclusion arrived.")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
