import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { NavigationProvider, AppLink, type NavigationAdapter } from "../navigation";
import { RouteDataPrefetch } from "./route-data-prefetch";

let qc: QueryClient;
let prefetched: unknown[][];
beforeEach(() => {
  vi.useFakeTimers();
  qc = new QueryClient();
  prefetched = [];
  vi.spyOn(qc, "prefetchQuery").mockImplementation(async (options) => {
    prefetched.push([...(options.queryKey as readonly unknown[])]);
  });
});
afterEach(() => vi.useRealTimers());

describe("RouteDataPrefetch Labrastro idle policy", () => {
  it("does not fetch unrelated page data while the workspace is idle", () => {
    const adapter: NavigationAdapter = {
      push: vi.fn(), replace: vi.fn(), back: vi.fn(), pathname: "/acme/issues",
      searchParams: new URLSearchParams(), hash: "", getShareableUrl: (path) => path,
    };
    render(
      <QueryClientProvider client={qc}><NavigationProvider value={adapter}><WorkspaceSlugProvider slug="acme">
        <RouteDataPrefetch wsId="ws-1" userId="user-1" guest={false}>
          <AppLink href="/acme/agents">Agents</AppLink>
          <AppLink href="/acme/projects">Projects</AppLink>
        </RouteDataPrefetch>
      </WorkspaceSlugProvider></NavigationProvider></QueryClientProvider>,
    );
    expect(prefetched).toHaveLength(0);
    vi.advanceTimersByTime(3000);
    expect(prefetched).toHaveLength(0);
  });
});
