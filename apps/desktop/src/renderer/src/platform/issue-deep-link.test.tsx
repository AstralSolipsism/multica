/**
 * OL-302 — desktop deep-link route probe. The real `DesktopNavigationProvider`
 * + tab store drive the canonical UUID→identifier rewrite through the real
 * `useCanonicalIssueUrl`, without mounting the issue page. The tab URL is the
 * address; the pending-hash/memento contract lives in
 * `navigation.labrastro.test.tsx`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render } from "@testing-library/react";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { useNavigation } from "@multica/views/navigation";
import { useCanonicalIssueUrl } from "@multica/views/issues/components/issue-detail-route";
import { DesktopNavigationProvider } from "./navigation";
import { useTabStore, getActiveTab, splitTabUrl } from "@/stores/tab-store";

vi.mock("@/stores/window-overlay-store", () => ({
  useWindowOverlayStore: Object.assign(() => null, {
    getState: () => ({ overlay: null, open: vi.fn(), close: vi.fn() }),
  }),
}));

vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(() => null, {
    getState: () => ({ logout: vi.fn() }),
  }),
}));

const P_UUID = "7a4f4b62-9b0f-4e3a-9d3c-5f1d0f2a9b11";

function identifierFor(routeId: string): string | undefined {
  if (routeId === P_UUID) return "TES-2";
  return routeId;
}

let adapter: ReturnType<typeof useNavigation> | null = null;

function RouteProbe() {
  const nav = useNavigation();
  adapter = nav;
  const url = useTabStore((s) => getActiveTab(s)?.url ?? "/");
  const routeId = splitTabUrl(url).pathname.split("/").pop()!;
  useCanonicalIssueUrl(routeId, identifierFor(routeId), nav.hash);
  return null;
}

function activePath() {
  return splitTabUrl(getActiveTab(useTabStore.getState())!.url).pathname;
}

beforeEach(() => {
  vi.clearAllMocks();
  useTabStore.getState().reset();
  useTabStore.getState().switchWorkspace("acme", "/acme/issues");
  Object.defineProperty(window, "desktopAPI", {
    configurable: true,
    value: {
      runtimeConfig: { ok: true, config: { appUrl: "https://app.example" } },
    },
  });
});

function renderShell() {
  render(
    <WorkspaceSlugProvider slug="acme">
      <DesktopNavigationProvider>
        <RouteProbe />
      </DesktopNavigationProvider>
    </WorkspaceSlugProvider>,
  );
}

describe("desktop issue deep links (route probe)", () => {
  it("rewrites a UUID tab URL to the identifier spelling", async () => {
    renderShell();
    await act(async () => adapter!.push(`/acme/issues/${P_UUID}`));
    expect(activePath()).toBe("/acme/issues/TES-2");
  });

  it("OL-302 a second UUID visit of the same issue rewrites the tab URL again", async () => {
    renderShell();
    await act(async () => adapter!.push(`/acme/issues/${P_UUID}`));
    expect(activePath()).toBe("/acme/issues/TES-2");

    await act(async () => adapter!.push("/acme/issues/OTHER-1"));
    expect(activePath()).toBe("/acme/issues/OTHER-1");

    await act(async () => adapter!.push(`/acme/issues/${P_UUID}`));
    expect(activePath()).toBe("/acme/issues/TES-2");
  });

  it("carries the comment fragment through the canonical rewrite", async () => {
    renderShell();
    await act(async () => adapter!.push(`/acme/issues/${P_UUID}#comment-b`));
    expect(getActiveTab(useTabStore.getState())!.url).toContain(
      "/acme/issues/TES-2#comment-b",
    );
  });

  it("leaves an already-canonical tab URL alone", async () => {
    renderShell();
    await act(async () => adapter!.push("/acme/issues/TES-2"));
    expect(activePath()).toBe("/acme/issues/TES-2");
  });
});
