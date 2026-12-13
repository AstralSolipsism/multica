import { describe, expect, it } from "vitest";
import type { WikiGraph, WikiGraphNode } from "@multica/core/api";
import { sliceLocalWikiGraph } from "./engineering-baseline-graph";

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
    { source: "a", target: "e", kind: "hierarchy" },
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

  it("excludes hierarchy by default and supports an explicit edge filter", () => {
    expect(sliceLocalWikiGraph(graph, "a", 1).nodes.map((node) => node.slug)).not.toContain("e");
    expect(sliceLocalWikiGraph(graph, "a", 1, () => true).nodes.map((node) => node.slug)).toEqual(["a", "b", "e"]);
  });

  it("returns an isolated center and handles a missing center without inventing nodes", () => {
    expect(sliceLocalWikiGraph(graph, "isolated", 2)).toEqual({ nodes: [node("isolated")], edges: [] });
    expect(sliceLocalWikiGraph(graph, "missing", 1)).toEqual({ nodes: [], edges: [] });
  });
});
