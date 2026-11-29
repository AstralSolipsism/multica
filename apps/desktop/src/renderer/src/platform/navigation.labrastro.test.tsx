import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, render } from "@testing-library/react";
import {
  bindWorkspaceSlugLookup,
  createQueryClient,
} from "@multica/core/query-client";
import { workspaceKeys } from "@multica/core/workspace/queries";
import { useEffect } from "react";

// MUL-4741: the adapter mutates tab sessions in the REAL store (no router,
// no mocks needed for it anymore) — the Coordinator, not tested here, is
// what projects sessions into the single router. Overlay and auth stay
// mocked so we can spy on their entry points.

const overlay = vi.hoisted(() => ({
  overlay: null as null | { type: string },
  open: vi.fn(),
  close: vi.fn(),
}));

vi.mock("@/stores/window-overlay-store", () => ({
  useWindowOverlayStore: Object.assign(() => null, {
    getState: () => overlay,
  }),
}));

const auth = vi.hoisted(() => ({ logout: vi.fn() }));

vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(() => null, {
    getState: () => auth,
  }),
}));

import { DesktopNavigationProvider, routeContentLinkPath, routeIssueDeepLinkPath } from "./navigation";
import { useNavigation } from "@multica/views/navigation";
import { useTabStore, getActiveTab, scrollMementoKey } from "@/stores/tab-store";

let unbindWorkspaces: () => void = () => {};

/** Give the current account membership of `slugs`, as the mounted provider would. */
function withWorkspaces(slugs: string[]) {
  const client = createQueryClient();
  unbindWorkspaces = bindWorkspaceSlugLookup(client);
  client.setQueryData(workspaceKeys.list(), slugs.map((slug) => ({ slug })));
  return client;
}

afterEach(() => unbindWorkspaces());

beforeEach(() => {
  overlay.open.mockReset();
  overlay.close.mockReset();
  overlay.overlay = null;
  auth.logout.mockReset();
  useTabStore.getState().reset();
  useTabStore.getState().switchWorkspace("acme"); // default tab /acme/issues
  Object.defineProperty(window, "desktopAPI", {
    configurable: true,
    value: {
      runtimeConfig: { ok: true, config: { appUrl: "https://app.example" } },
    },
  });
});

function captureAdapter(onAdapter: (adapter: ReturnType<typeof useNavigation>) => void) {
  function Probe() {
    const nav = useNavigation();
    useEffect(() => {
      onAdapter(nav);
    }, [nav]);
    return null;
  }
  return Probe;
}

function renderProvider() {
  let adapter: ReturnType<typeof useNavigation> | null = null;
  const Probe = captureAdapter((a) => {
    adapter = a;
  });
  render(
    <DesktopNavigationProvider>
      <Probe />
    </DesktopNavigationProvider>,
  );
  return () => adapter!;
}

function acmeGroup() {
  return useTabStore.getState().byWorkspace.acme;
}

describe("openInNewTab", () => {
  it("leaves this window's memento intact when a comment link opens in another workspace window", () => {
    withWorkspaces(["acme", "beta"]);
    const focusWorkspaceWindow = vi.fn(() => true);
    window.desktopAPI.focusWorkspaceWindow = focusWorkspaceWindow;
    const route = "/beta/issues/OL-2";
    const entry = "highlight:issue-2";
    const active = getActiveTab(useTabStore.getState())!;
    useTabStore.getState().commitViewState(active.id, route, entry, "old-comment");
    const getAdapter = renderProvider();

    act(() => getAdapter().push(`${route}#comment-new-comment`));

    expect(focusWorkspaceWindow).toHaveBeenCalledExactlyOnceWith("beta", `${route}#comment-new-comment`);
    expect(useTabStore.getState().activeWorkspaceSlug).toBe("acme");
    expect(getActiveTab(useTabStore.getState())?.memento.view[scrollMementoKey(route, entry)]).toBe("old-comment");
  });
  it("updates the existing engineering tab when a new wiki page arrives", () => {
    const store = useTabStore.getState();
    const issuesId = acmeGroup().activeTabId;
    store.openTab(
      "/acme/projects/p1/engineering?page=rev-1",
      "Engineering",
      { activate: true },
    );
    const engineeringId = acmeGroup().activeTabId;
    store.setActiveTab(issuesId);
    const getAdapter = renderProvider();

    act(() => {
      getAdapter().openInNewTab!(
        "/acme/projects/p1/engineering?page=rev-2",
        "Engineering",
      );
    });

    const active = getActiveTab(useTabStore.getState())!;
    expect(active.id).toBe(engineeringId);
    expect(active.url).toBe("/acme/projects/p1/engineering?page=rev-2");
    expect(acmeGroup().tabs).toHaveLength(2);
  });
});

// OL-270: a push carrying a `#comment-…` deep link is fresh landing intent —
// the destination route's "highlight already landed" memento must not
// suppress it, or clicking the same comment link twice never lands twice.
// Restores (tab switch back) never pass through push, so they keep the
// record and its re-jump suppression.
describe("comment deep-link memento handling", () => {
  const UUID_B = "cb240efb-154c-42a8-ae92-42b02676feca";

  it("clears the destination route's landed record on push with a #comment-… hash", () => {
    const getAdapter = renderProvider();
    const tabId = acmeGroup().activeTabId;
    useTabStore.getState().commitViewState(tabId, "/acme/issues/TES-2", "highlight:i2", "c1");

    getAdapter().push("/acme/issues/TES-2#comment-c1");

    expect(acmeGroup().tabs[0].memento.view).toEqual({});
    expect(getActiveTab(useTabStore.getState())?.url).toBe("/acme/issues/TES-2#comment-c1");
  });

  it("keeps the record for pushes without a comment anchor", () => {
    const getAdapter = renderProvider();
    const tabId = acmeGroup().activeTabId;
    useTabStore.getState().commitViewState(tabId, "/acme/issues/TES-2", "highlight:i2", "c1");

    getAdapter().push("/acme/issues/TES-2#activity");
    getAdapter().push("/acme/issues/TES-2");

    expect(acmeGroup().tabs[0].memento.view).toEqual({
      "/acme/issues/TES-2::highlight:i2": "c1",
    });
  });

  it("clears the record for a content link (multica:navigate path) too", () => {
    const tabId = acmeGroup().activeTabId;
    useTabStore.getState().commitViewState(tabId, "/acme/issues/TES-2", "highlight:i2", "c1");

    routeContentLinkPath("/acme/issues/TES-2#comment-c1");

    expect(acmeGroup().tabs[0].memento.view).toEqual({});
  });

  it("clears the record for a desktop issue deep link targeting an existing tab", () => {
    const store = useTabStore.getState();
    store.openTab("/acme/issues/TES-2", "TES-2", { activate: true });
    const tabId = acmeGroup().activeTabId;
    store.commitViewState(tabId, "/acme/issues/TES-2", "highlight:i2", "c1");

    routeIssueDeepLinkPath("/acme/issues/TES-2#comment-c1");

    expect(getActiveTab(useTabStore.getState())?.memento.view).toEqual({});
    expect(getActiveTab(useTabStore.getState())?.url).toBe("/acme/issues/TES-2#comment-c1");
  });

  it("carries view-state records over only on replaceCanonical (the canonical rewrite)", () => {
    const getAdapter = renderProvider();
    const tabId = acmeGroup().activeTabId;
    // The tab is sitting on the UUID spelling, as after a source-context jump…
    getAdapter().push(`/acme/issues/${UUID_B}#comment-c1`);
    // …and the landing wrote its record under that spelling.
    useTabStore.getState().commitViewState(tabId, `/acme/issues/${UUID_B}`, "highlight:i2", "c1");

    getAdapter().replaceCanonical!("/acme/issues/TES-2#comment-c1");

    expect(acmeGroup().tabs[0].memento.view).toEqual({
      "/acme/issues/TES-2::highlight:i2": "c1",
    });
  });

  it("migrating is overwrite-style: a record the fresh push cleared does not resurrect", () => {
    const getAdapter = renderProvider();
    const tabId = acmeGroup().activeTabId;
    // Visit 1 landed and the record was migrated onto the identifier route…
    useTabStore.getState().commitViewState(tabId, "/acme/issues/TES-2", "highlight:i2", "c1");
    // …visit 2 is a fresh UUID push (clears the UUID route's records — none —
    // and must NOT see the identifier one back).

    getAdapter().push(`/acme/issues/${UUID_B}#comment-c1`);
    getAdapter().replaceCanonical!("/acme/issues/TES-2#comment-c1");

    expect(acmeGroup().tabs[0].memento.view).toEqual({});
  });

  it("does not migrate or clear the record on a plain replace", () => {
    const getAdapter = renderProvider();
    const tabId = acmeGroup().activeTabId;
    getAdapter().push(`/acme/issues/${UUID_B}`);
    useTabStore.getState().commitViewState(tabId, `/acme/issues/${UUID_B}`, "highlight:i2", "c1");

    getAdapter().replace("/acme/issues/TES-2#comment-c1");

    // Untouched: only `replaceCanonical` carries records across a respelling.
    expect(acmeGroup().tabs[0].memento.view).toEqual({
      "/acme/issues/cb240efb-154c-42a8-ae92-42b02676feca::highlight:i2": "c1",
    });
  });

  it("does not clear the record when replaceCanonical carries no comment anchor", () => {
    const getAdapter = renderProvider();
    const tabId = acmeGroup().activeTabId;
    getAdapter().push("/acme/issues/TES-2");
    useTabStore.getState().commitViewState(tabId, "/acme/issues/TES-2", "highlight:i2", "c1");

    getAdapter().replace("/acme/issues/TES-2#comment-c1");

    expect(acmeGroup().tabs[0].memento.view).toEqual({
      "/acme/issues/TES-2::highlight:i2": "c1",
    });
  });
});
