import { createElement } from "react";
import { renderWithI18n } from "../../../test/i18n";
import { describe, expect, it } from "vitest";
import type { WikiGraph, WikiGraphNode } from "@multica/core/api";
import { cullGraphLabels, displayGraph, graphLabelScale, graphLabelText } from "./engineering-baseline-graph-canvas";
import { sliceLocalWikiGraph, WikiLocalGraph } from "./engineering-baseline-graph";

function node(slug: string): WikiGraphNode {
  return {
    slug,
    title: slug.toUpperCase(),
    parentSlug: null,
    depth: 1,
    inboundCount: 0,
    outboundCount: 0,
    tags: [],
    hasOpenThreads: false,
    relatedIssueCount: 0,
    excerpt: "",
  };
}

const graph: WikiGraph = {
  nodes: ["a", "b", "c", "d", "e", "isolated"].map(node),
  edges: [
    { source: "a", target: "b", kind: "wikilink" },
    { source: "b", target: "a", kind: "wikilink" },
    { source: "b", target: "c", kind: "wikilink" },
    { source: "c", target: "b", kind: "wikilink" },
    { source: "c", target: "d", kind: "wikilink" },
  ],
};

describe("sliceLocalWikiGraph", () => {
  it("returns the one-hop undirected neighbourhood and its induced directed edges", () => {
    const result = sliceLocalWikiGraph(graph, "a", 1);
    expect(result.nodes.map((node) => node.slug)).toEqual(["a", "b"]);
    expect(result.edges).toEqual([
      { source: "a", target: "b", kind: "wikilink" },
      { source: "b", target: "a", kind: "wikilink" },
    ]);
  });

  it("extends to two hops and keeps links between selected neighbours", () => {
    const result = sliceLocalWikiGraph(graph, "a", 2);
    expect(result.nodes.map((node) => node.slug)).toEqual(["a", "b", "c"]);
    expect(result.edges).toContainEqual({ source: "b", target: "c", kind: "wikilink" });
    expect(result.edges).toContainEqual({ source: "c", target: "b", kind: "wikilink" });
    expect(result.edges).not.toContainEqual({ source: "c", target: "d", kind: "wikilink" });
  });

  it("groups every descendant with its top-level page", () => {
    const nodes = [node("a"), { ...node("b"), parentSlug: "a" }, { ...node("c"), parentSlug: "b" }, node("d")];
    expect(displayGraph({ nodes, edges: [] }, false, true).nodes.map((n) => n.group)).toEqual(["a", "a", "a", "d"]);
  });

  it("returns an isolated center and handles a missing center without inventing nodes", () => {
    expect(sliceLocalWikiGraph(graph, "isolated", 2)).toEqual({ nodes: [node("isolated")], edges: [] });
    expect(sliceLocalWikiGraph(graph, "missing", 1)).toEqual({ nodes: [], edges: [] });
  });
});

describe("graph labels", () => {
  it("truncates only titles over 14 characters and reveals full focused titles", () => {
    expect(graphLabelText("fourteen chars")).toBe("fourteen chars");
    expect(graphLabelText("fifteen chars!!")).toBe("fifteen chars!…");
    expect(graphLabelText("fifteen chars!!", true)).toBe("fifteen chars!!");
  });

  it("culls overlaps by focus, current page, search match, then degree", () => {
    const label = (id: string, priority: "plain" | "search" | "current" | "focused" = "plain", degree = 0) => ({
      id, degree, focused: priority === "focused", hovered: false, current: priority === "current", searchMatch: priority === "search",
      bounds: { left: 0, top: 0, right: 100, bottom: 20 },
    });
    expect([...cullGraphLabels([label("search", "search"), label("focus", "focused"), label("current", "current")])]).toEqual(["focus"]);
    expect([...cullGraphLabels([label("search", "search"), label("current", "current")])]).toEqual(["current"]);
    expect([...cullGraphLabels([label("plain"), label("search", "search")])]).toEqual(["search"]);
    expect([...cullGraphLabels([label("low", "plain", 1), label("high", "plain", 2)])]).toEqual(["high"]);
  });

  it("keeps the hovered label over an overlapping selected label with a higher degree", () => {
    const label = (id: string, degree: number, hovered: boolean) => ({
      id, degree, focused: true, hovered, current: false, searchMatch: false,
      bounds: { left: 0, top: 0, right: 100, bottom: 20 },
    });
    expect(cullGraphLabels([label("selected", 5, false), label("hovered", 1, true)])).toEqual(new Set(["hovered"]));
  });

  it("recovers overlapping global labels as zoom increases", () => {
    const visibleCounts = [1, 2, 3, 4].map((zoom) => {
      const width = 154 * zoom * graphLabelScale(zoom, false);
      const halfGap = 30 * zoom;
      const label = (id: string, center: number) => ({
        id, degree: 0, focused: false, hovered: false, current: false, searchMatch: false,
        bounds: { left: center - width / 2, top: 0, right: center + width / 2, bottom: 20 },
      });
      return cullGraphLabels([label("a", -halfGap), label("b", halfGap)]).size;
    });
    expect(visibleCounts).toEqual([1, 1, 1, 2]);
  });

  it("keeps labels whose screen-space bounds do not overlap", () => {
    const label = (id: string, left: number) => ({
      id, degree: 0, focused: false, hovered: false, current: false, searchMatch: false,
      bounds: { left, top: 0, right: left + 100, bottom: 20 },
    });
    expect(cullGraphLabels([label("a", 0), label("b", 100)])).toEqual(new Set(["a", "b"]));
  });
});

it("shows the local empty state without mounting a canvas for an isolated page", () => {
  const { container } = renderWithI18n(createElement(WikiLocalGraph, {
    graph, currentSlug: "isolated", loading: false, error: false,
    onRetry() {}, onExpand() {}, onNavigate() {},
  }));
  expect(container).toHaveTextContent("No local relationships yet.");
  expect(container.querySelector("[data-wiki-graph-canvas]")).toBeNull();
});
