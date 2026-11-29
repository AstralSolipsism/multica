/**
 * OL-270 / OL-302 — web deep-link route probe. The real `WebNavigationProvider`
 * drives the canonical UUID→identifier rewrite through `useCanonicalIssueUrl`
 * (the real route hook), without mounting the issue page: the landing details
 * live in `issue-detail-route.highlight.test.tsx` and the pending-hash/adapter
 * contract in `navigation.labrastro.test.tsx`.
 *
 * No real sleeps: the rewrite runs in an effect, and the pending-hash record
 * reports the fragment on the destination's first render.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "@testing-library/react";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import {
  useNavigation,
  type NavigationAdapter,
} from "@multica/views/navigation";
import { useCanonicalIssueUrl } from "@multica/views/issues/components/issue-detail-route";
import { WebNavigationProvider } from "./navigation";

const router = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  prefetch: vi.fn(),
}));
const nav = vi.hoisted(() => ({ pathname: "/acme/issues" }));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(),
}));

const P_UUID = "7a4f4b62-9b0f-4e3a-9d3c-5f1d0f2a9b11";

let adapter: NavigationAdapter | null = null;

function RouteProbe({
  routeId,
  identifier,
  hash,
}: {
  routeId: string;
  identifier?: string;
  hash?: string;
}) {
  useCanonicalIssueUrl(routeId, identifier, hash);
  adapter = useNavigation();
  return null;
}

function renderRoute(props: {
  routeId: string;
  identifier?: string;
  hash?: string;
}) {
  const tree = (next: typeof props) => (
    <WorkspaceSlugProvider slug="acme">
      <WebNavigationProvider>
        <RouteProbe {...next} />
      </WebNavigationProvider>
    </WorkspaceSlugProvider>
  );
  const view = render(tree(props));
  return { rerender: (next: typeof props) => view.rerender(tree(next)) };
}

function setWindowUrl(path: string) {
  window.history.replaceState({}, "", path);
  nav.pathname = path.split("?")[0]!.split("#")[0]!;
}

beforeEach(() => {
  vi.clearAllMocks();
  setWindowUrl("/acme/issues");
});

afterEach(() => {
  setWindowUrl("/acme/issues");
});

describe("web issue deep links (route probe)", () => {
  it("rewrites a UUID URL to the identifier spelling and keeps the comment fragment", () => {
    setWindowUrl(`/acme/issues/${P_UUID}#comment-b`);
    nav.pathname = "/acme/issues";
    renderRoute({ routeId: P_UUID, identifier: "TES-2", hash: "#comment-b" });

    expect(router.replace).toHaveBeenCalledWith("/acme/issues/TES-2#comment-b");
  });

  it("does not rewrite an address that is already canonical", () => {
    setWindowUrl("/acme/issues/TES-2#comment-b");
    nav.pathname = "/acme/issues/TES-2";
    renderRoute({ routeId: "TES-2", identifier: "TES-2", hash: "#comment-b" });

    expect(router.replace).not.toHaveBeenCalled();
  });

  it("OL-302 a later UUID visit of the same issue rewrites again", () => {
    setWindowUrl(`/acme/issues/${P_UUID}`);
    nav.pathname = "/acme/issues";
    const view = renderRoute({ routeId: P_UUID, identifier: "TES-2" });
    expect(router.replace).toHaveBeenCalledTimes(1);

    // The rewrite committed: the route is now the identifier spelling, so the
    // hook's once-guard is scoped to the previous routeId stint.
    setWindowUrl("/acme/issues/TES-2");
    nav.pathname = "/acme/issues/TES-2";
    view.rerender({ routeId: "TES-2", identifier: "TES-2" });
    expect(router.replace).toHaveBeenCalledTimes(1);

    // Leave and come back through the UUID spelling: this is a new visit and
    // must rewrite again (OL-302).
    setWindowUrl("/acme/issues/OTHER-1");
    nav.pathname = "/acme/issues/OTHER-1";
    view.rerender({ routeId: "OTHER-1", identifier: "OTHER-1" });
    setWindowUrl(`/acme/issues/${P_UUID}`);
    nav.pathname = "/acme/issues";
    view.rerender({ routeId: P_UUID, identifier: "TES-2" });
    expect(router.replace).toHaveBeenCalledTimes(2);
    expect(router.replace).toHaveBeenLastCalledWith("/acme/issues/TES-2");
  });

  it("reports the pushed comment fragment to the destination's first render", () => {
    setWindowUrl("/acme/issues/TES-1");
    nav.pathname = "/acme/issues/TES-1";
    const view = renderRoute({ routeId: "TES-1", identifier: "TES-1" });

    // A route-level push while the address bar still shows the previous page.
    // Next commits history a commit later, so the destination's first render
    // (the rerender below) must read the recorded target's fragment.
    adapter!.push(`/acme/issues/${P_UUID}#comment-b`);
    // Next renders the destination (pathname updates) while the address bar
    // still shows the source route; the pending record bridges that commit.
    nav.pathname = `/acme/issues/${P_UUID}`;
    view.rerender({ routeId: P_UUID, identifier: "TES-2", hash: "#comment-b" });
    expect(adapter!.hash).toBe("#comment-b");
  });
});
