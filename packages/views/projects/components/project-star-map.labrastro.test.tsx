import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { ProjectStarMap } from "./project-star-map";

const starMapMock = vi.hoisted(() => vi.fn());
vi.mock("../../issues/dag/star-map-view", () => ({
  StarMapDagView: (props: { intent: "line" | "chain"; onIntentChange: (intent: "line" | "chain") => void }) => {
    starMapMock(props);
    return <button type="button" onClick={() => props.onIntentChange("chain")}>Use chain</button>;
  },
}));
vi.mock("../../issues/components/issue-peek", () => ({ IssuePeekHost: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("../../issues/surface/peek-context", () => ({ useIssuePeekActions: () => ({ open: vi.fn() }) }));

function renderStarMap(search: string) {
  const replace = vi.fn();
  const adapter: NavigationAdapter = {
    push: vi.fn(), replace, back: vi.fn(), pathname: "/acme/projects/p1",
    searchParams: new URLSearchParams(search), hash: "", getShareableUrl: (path) => path,
  };
  render(<NavigationProvider value={adapter}><ProjectStarMap projectId="p1" onOpenIssues={vi.fn()} /></NavigationProvider>);
  return replace;
}

describe("ProjectStarMap intent deep links", () => {
  it("passes a copied chain intent to the existing star map", () => {
    renderStarMap("tab=star_map&focus=i1&intent=chain");
    expect(starMapMock).toHaveBeenLastCalledWith(expect.objectContaining({ intent: "chain" }));
  });

  it("writes chain mode to the URL without dropping the focused task", () => {
    const replace = renderStarMap("tab=star_map&focus=i1");
    fireEvent.click(screen.getByRole("button", { name: "Use chain" }));
    expect(replace).toHaveBeenCalledWith("/acme/projects/p1?tab=star_map&focus=i1&intent=chain");
  });
});
