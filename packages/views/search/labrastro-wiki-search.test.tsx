import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import type { WikiSearchHit } from "@multica/core/api";
import type { CommandBarContext } from "@multica/core/command-bar";
import {
  mergeWikiHits,
  useWikiSearch,
  type WikiPaletteHit,
} from "./labrastro-wiki-search";
import type { SearchScope } from "./matching";

const WS = "ws-1";
const PROJECT = "project-1";
const projectContext = {
  kind: "project",
  project: { id: PROJECT },
} as CommandBarContext;

function localHit(over: Partial<WikiPaletteHit> = {}): WikiPaletteHit {
  return {
    key: "wiki:page-1:",
    pageId: "page-1",
    slug: "overview",
    title: "Overview",
    kind: "page",
    score: 80,
    ...over,
  };
}

function bodyHit(over: Partial<WikiSearchHit> = {}): WikiSearchHit {
  return {
    pageId: "page-1",
    slug: "overview",
    title: "Overview",
    sectionAnchor: "rules",
    sectionTitle: "Rules",
    snippet: "Read the rules",
    match: "body",
    ...over,
  };
}

describe("mergeWikiHits", () => {
  const local = [
    localHit(),
    localHit({
      key: "wiki:page-1:rules",
      kind: "section",
      anchor: "rules",
      sectionTitle: "Rules",
    }),
  ];
  const server = [
    bodyHit({ snippet: "截断边界](mention://issue/9999) needle __重点__" }),
    bodyHit({
      pageId: "page-2",
      slug: "architecture",
      title: "Architecture",
      sectionAnchor: "deployment",
      sectionTitle: "Deployment",
      snippet: "Deployment rules",
    }),
  ];

  it("lends fresh body excerpts to local targets and appends only new targets", () => {
    const merged = mergeWikiHits(local, server, "rules");

    expect(merged.map((hit) => [hit.key, hit.snippet, hit.stale])).toEqual([
      ["wiki:page-1:", undefined, undefined],
      ["wiki:page-1:rules", "截断边界 needle 重点", undefined],
      ["wiki:page-2:deployment", "Deployment rules", undefined],
    ]);
  });

  it("keeps old server-only targets disabled without lending their excerpts", () => {
    const merged = mergeWikiHits(local, server, "different", true);

    expect(merged.map((hit) => [hit.key, hit.snippet, hit.stale])).toEqual([
      ["wiki:page-1:", undefined, undefined],
      ["wiki:page-1:rules", undefined, undefined],
      ["wiki:page-2:deployment", "Deployment rules", true],
    ]);
  });
});

describe("useWikiSearch", () => {
  let getProjectEngineeringConfig: Mock;
  let getProjectWikiTree: Mock;
  let searchProjectWiki: Mock;

  beforeEach(() => {
    getProjectEngineeringConfig = vi.fn(async () => ({ engineering: { enabled: true } }));
    getProjectWikiTree = vi.fn(async () => ({
      pages: [
        {
          id: "page-1",
          slug: "operations",
          title: "Operations",
          archivedAt: null,
          sections: [{ anchor: "rotation", title: "Rotation policy", level: 2 }],
        },
        {
          id: "archived-page",
          slug: "rotation-archive",
          title: "Rotation archive",
          archivedAt: "2026-01-01T00:00:00Z",
          sections: [],
        },
      ],
    }));
    searchProjectWiki = vi.fn(async () => ({ results: [] }));
    setApiInstance({
      getProjectEngineeringConfig,
      getProjectWikiTree,
      searchProjectWiki,
    } as unknown as ApiClient);
  });

  function wrapper(client: QueryClient) {
    return function Wrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    };
  }

  it("shows active local targets before the body request and marks them stale after query changes", async () => {
    const pendingBody = Promise.withResolvers<{ results: WikiSearchHit[] }>();
    searchProjectWiki.mockReturnValue(pendingBody.promise);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, rerender } = renderHook(
      (query: string) => useWikiSearch(WS, query, [projectContext], {
        active: true,
        scope: "all",
        guest: false,
      }),
      { initialProps: "rotation", wrapper: wrapper(client) },
    );

    await waitFor(() => expect(result.current.hits.map((hit) => hit.key)).toEqual([
      "wiki:page-1:rotation",
    ]));
    await waitFor(() => expect(searchProjectWiki).toHaveBeenCalledWith(WS, PROJECT, "rotation", { limit: 50 }));
    await act(async () => pendingBody.resolve({
      results: [
        bodyHit({
          pageId: "page-1",
          slug: "operations",
          title: "Operations",
          sectionAnchor: "rotation",
          sectionTitle: "Rotation policy",
          snippet: "Rotation __steps__",
        }),
        bodyHit({
          pageId: "page-2",
          slug: "architecture",
          title: "Architecture",
          sectionAnchor: "deployment",
          sectionTitle: "Deployment",
          snippet: "Rotation fallback",
        }),
      ],
    }));
    await waitFor(() => expect(result.current.hits.map((hit) => [hit.key, hit.snippet])).toEqual([
      ["wiki:page-1:rotation", "Rotation steps"],
      ["wiki:page-2:deployment", "Rotation fallback"],
    ]));

    rerender("different");

    expect(result.current.hits).toHaveLength(2);
    expect(result.current.hits.every((hit) => hit.stale)).toBe(true);
  });

  it("does not query outside all-scope, for guests, or when engineering is disabled", async () => {
    getProjectEngineeringConfig.mockResolvedValue({ engineering: { enabled: false } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, rerender } = renderHook(
      ({ scope, guest }: { scope: SearchScope; guest: boolean }) => useWikiSearch(
        WS,
        "rotation",
        [projectContext],
        { active: true, scope, guest },
      ),
      { initialProps: { scope: "issues" as SearchScope, guest: false }, wrapper: wrapper(client) },
    );

    expect(getProjectEngineeringConfig).not.toHaveBeenCalled();
    rerender({ scope: "all", guest: true });
    expect(getProjectEngineeringConfig).not.toHaveBeenCalled();
    rerender({ scope: "all", guest: false });
    await waitFor(() => expect(getProjectEngineeringConfig).toHaveBeenCalledTimes(1));

    expect(getProjectWikiTree).not.toHaveBeenCalled();
    expect(searchProjectWiki).not.toHaveBeenCalled();
    expect(result.current.hits).toEqual([]);
  });
});
