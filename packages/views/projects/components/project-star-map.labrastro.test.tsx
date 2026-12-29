import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearIssueSurfaceViewState } from "@multica/core/issues/stores";
import { useViewStore, useViewStoreApi } from "@multica/core/issues/stores/view-store-context";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { ProjectStarMap } from "./project-star-map";

const starMapMock = vi.hoisted(() => vi.fn());
vi.mock("../../issues/dag/star-map-view", () => ({
  StarMapDagView: (props: {
    intent?: "line" | "chain";
    onIntentChange?: (intent: "line" | "chain") => void;
    onOpenLegacy: () => void;
  }) => {
    starMapMock(props);
    return (
      <div data-testid="star-map-renderer">
        <button type="button" onClick={() => props.onIntentChange?.("chain")}>Use chain</button>
        <button type="button" onClick={props.onOpenLegacy}>Layered flow</button>
      </div>
    );
  },
}));
vi.mock("../../issues/dag/dag-view", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../issues/dag/dag-view")>();
  const ActualDagView = actual.DagView;
  return {
    ...actual,
    DagView: (props: import("../../issues/dag/dag-view").DagViewProps) => {
      const storeApi = useViewStoreApi();
      const renderer = useViewStore((s) => s.dagRenderer);
      return renderer === "legacy" ? (
        <div data-testid="legacy-dag-renderer">
          <button type="button" onClick={() => storeApi.getState().setDagRenderer("star")}>Task Star Map</button>
        </div>
      ) : (
        <ActualDagView {...props} />
      );
    },
  };
});
vi.mock("../../issues/components/issue-peek", () => ({ IssuePeekHost: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("../../issues/shared/surface/peek-context", () => ({ useIssuePeekActions: () => ({ open: vi.fn() }) }));

function renderStarMap(search: string) {
  const push = vi.fn();
  const replace = vi.fn();
  const adapter: NavigationAdapter = {
    push, replace, back: vi.fn(), pathname: "/acme/projects/p1",
    searchParams: new URLSearchParams(search), hash: "", getShareableUrl: (path) => path,
  };
  render(<NavigationProvider value={adapter}><ProjectStarMap projectId="p1" /></NavigationProvider>);
  return { push, replace };
}

beforeEach(() => {
  starMapMock.mockClear();
  clearIssueSurfaceViewState("project:p1:star-map");
});

describe("ProjectStarMap", () => {
  it("passes a copied chain intent to the existing star map", () => {
    renderStarMap("tab=star_map&focus=i1&intent=chain");
    expect(starMapMock).toHaveBeenLastCalledWith(expect.objectContaining({ intent: "chain" }));
  });

  it("writes chain mode to the URL without dropping the focused task", () => {
    const { replace } = renderStarMap("tab=star_map&focus=i1");
    fireEvent.click(screen.getByRole("button", { name: "Use chain" }));
    expect(replace).toHaveBeenCalledWith("/acme/projects/p1?tab=star_map&focus=i1&intent=chain");
  });

  it("switches in-place between Star Map and Layered Flow without navigating away", () => {
    const { push, replace } = renderStarMap("tab=star_map");
    expect(screen.getByTestId("star-map-renderer")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Layered flow" }));
    expect(screen.getByTestId("legacy-dag-renderer")).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Task Star Map" }));
    expect(screen.getByTestId("star-map-renderer")).toBeInTheDocument();
  });
});
