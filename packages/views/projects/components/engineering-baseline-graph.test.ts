import { createElement } from "react";
import { renderWithI18n } from "../../test/i18n";
import { describe, expect, it } from "vitest";
import type { WikiGraph, WikiGraphNode } from "@multica/core/api";
import { displayGraph } from "./engineering-baseline-graph-canvas";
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

it("shows the local empty state without mounting a canvas for an isolated page", () => {
  const { container } = renderWithI18n(createElement(WikiLocalGraph, {
    graph, currentSlug: "isolated", loading: false, error: false,
    onRetry() {}, onExpand() {}, onNavigate() {},
  }));
  expect(container).toHaveTextContent("No local relationships yet.");
  expect(container.querySelector("[data-wiki-graph-canvas]")).toBeNull();
});
