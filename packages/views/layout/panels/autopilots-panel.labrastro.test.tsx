import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { renderWithI18n } from "../../test/i18n";
import { SpacePanelOpenProvider } from "../space-panel-open-context";
import { AutopilotsPanel } from "./autopilots-panel";

vi.mock("@multica/core/api", () => ({ api: { listAutopilots: vi.fn(), listWorkspaceWakeups: vi.fn() } }));
vi.mock("@multica/core/paths", () => ({
  useCurrentWorkspace: () => ({ id: "ws" }),
  useWorkspacePaths: () => ({ autopilots: () => "/ws/autopilots", autopilotDetail: (id: string) => `/ws/autopilots/${id}` }),
}));

beforeEach(() => {
  vi.mocked(api.listAutopilots).mockReset().mockResolvedValue({ autopilots: [], total: 0 });
  vi.mocked(api.listWorkspaceWakeups).mockReset().mockResolvedValue({ items: [], total: 0, counts: { all: 0, active: 0, paused: 0, disabled: 0, ended: 0 }, agents: [] });
});

describe("AutopilotsPanel Labrastro query gating", () => {
  it("does not fetch or poll while the space panel is closed", () => {
    const adapter: NavigationAdapter = {
      pathname: "/ws/autopilots", searchParams: new URLSearchParams(), hash: "",
      push: vi.fn(), replace: vi.fn(), back: vi.fn(), getShareableUrl: (path) => path,
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderWithI18n(
      <QueryClientProvider client={client}><NavigationProvider value={adapter}>
        <SpacePanelOpenProvider open={false}><AutopilotsPanel /></SpacePanelOpenProvider>
      </NavigationProvider></QueryClientProvider>,
    );
    expect(api.listAutopilots).not.toHaveBeenCalled();
    expect(api.listWorkspaceWakeups).not.toHaveBeenCalled();
  });
});
