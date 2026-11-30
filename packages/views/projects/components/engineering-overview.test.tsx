import { describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { EngineeringOverview, projectEngineeringRedirect } from "./engineering-overview";

describe("EngineeringOverview compatibility redirect", () => {
  it.each([
    ["", "/acme/projects/p1?tab=overview"],
    ["tab=board", "/acme/projects/p1?tab=overview"],
    ["tab=stages&stage=unstaged&group=blocked&page=dropped", "/acme/projects/p1?tab=overview&stage=unstaged&group=blocked"],
    ["tab=activity&page=dropped", "/acme/projects/p1?tab=activity&feed=wiki"],
    ["tab=wiki&page=arch&section=intro&thread=t1&history=1&rev=4&stage=dropped", "/acme/projects/p1?tab=wiki&page=arch&section=intro&thread=t1&history=1&rev=4"],
    ["page=arch&section=intro", "/acme/projects/p1?tab=wiki&page=arch&section=intro"],
    ["candidate=legacy", "/acme/projects/p1?tab=wiki"],
  ])("maps %s", (search, expected) => {
    expect(projectEngineeringRedirect("acme", "p1", new URLSearchParams(search))).toBe(expected);
  });

  it("replaces the legacy route without adding a history entry", async () => {
    const replace = vi.fn();
    const adapter: NavigationAdapter = {
      push: vi.fn(), replace, back: vi.fn(), pathname: "/acme/projects/p1/engineering",
      searchParams: new URLSearchParams("tab=wiki&page=arch"), hash: "", getShareableUrl: (path) => path,
    };
    render(<NavigationProvider value={adapter}><EngineeringOverview workspaceSlug="acme" projectId="p1" /></NavigationProvider>);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/acme/projects/p1?tab=wiki&page=arch"));
    expect(adapter.push).not.toHaveBeenCalled();
  });
});
