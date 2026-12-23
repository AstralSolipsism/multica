import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import type { WikiSearchHit } from "@multica/core/api";
import type { CommandBarContext } from "@multica/core/command-bar";
import {
  projectEngineeringConfigOptions,
  projectWikiTreeOptions,
} from "@multica/core/projects/queries";
import {
  mergeWikiHits,
  useWikiSearch,
  type WikiPaletteHit,
} from "./labrastro-wiki-search";
import type { SearchScope } from "./matching";
import { DOC_SEARCH_DEBOUNCE_MS } from "./use-doc-search";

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

  it("matches page titles, slugs, and section titles", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, rerender } = renderHook(
      (query: string) => useWikiSearch(WS, query, [projectContext], {
        active: true,
        scope: "all",
        guest: false,
      }),
      { initialProps: "operations", wrapper: wrapper(client) },
    );

    await waitFor(() => expect(result.current.hits.map((hit) => hit.key)).toEqual(["wiki:page-1:"]));
    rerender("ops");
    expect(result.current.hits.map((hit) => hit.key)).toEqual(["wiki:page-1:"]);
    rerender("rotation");
    expect(result.current.hits.map((hit) => hit.key)).toEqual(["wiki:page-1:rotation"]);
    expect(result.current.hits.some((hit) => hit.pageId === "archived-page")).toBe(false);
  });

  it("debounces consecutive input so only the final query reaches the body API", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, rerender } = renderHook(
      (query: string) => useWikiSearch(WS, query, [projectContext], {
        active: true,
        scope: "all",
        guest: false,
      }),
      { initialProps: "r", wrapper: wrapper(client) },
    );

    await waitFor(() => expect(result.current.hits).not.toHaveLength(0));
    rerender("ro");
    rerender("rot");
    rerender("rotation");
    expect(searchProjectWiki).not.toHaveBeenCalled();
    await act(() => new Promise((resolve) => setTimeout(resolve, DOC_SEARCH_DEBOUNCE_MS + 25)));

    expect(searchProjectWiki.mock.calls.map((call) => call[2])).toEqual(["rotation"]);
  });

  it("drops another project's body hits on the switching frame and after its late response", async () => {
    const firstA = Promise.withResolvers<{ results: WikiSearchHit[] }>();
    const lateA = Promise.withResolvers<{ results: WikiSearchHit[] }>();
    const bPage = {
      id: "page-b",
      slug: "next",
      title: "B current",
      parentId: null,
      position: 0,
      archivedAt: null,
      currentRevisionNumber: 1,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      depth: 1,
      revisionCount: 1,
      sections: [],
      tags: [],
      aliases: [],
      current: null,
    };
    searchProjectWiki.mockImplementation((_ws: string, project: string, query: string) => {
      if (project === "project-a" && query === "rotation") return firstA.promise;
      if (project === "project-a" && query === "next") return lateA.promise;
      return Promise.resolve({ results: [] });
    });
    getProjectWikiTree.mockImplementation((_ws: string, project: string) => ({
      pages: project === "project-b" ? [bPage] : [],
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(projectEngineeringConfigOptions(WS, "project-b").queryKey, {
      engineering: {
        projectId: "project-b",
        workspaceId: WS,
        enabled: true,
        currentStage: 1,
        modeSummary: "Staged",
        deciderMemberIds: [],
        stages: [],
      },
      issueMilestones: {},
    });
    client.setQueryData(projectWikiTreeOptions(WS, "project-b", true).queryKey, {
      pages: [bPage],
      limits: { maxDepth: 6, maxPages: 500 },
    });
    const issueContext = (projectId: string) => ({
      kind: "issue",
      issue: { id: `issue-${projectId}`, project_id: projectId },
    } as CommandBarContext);
    const { result, rerender } = renderHook(
      ({ projectId, query }: { projectId: string; query: string }) => useWikiSearch(
        WS,
        query,
        [issueContext(projectId)],
        { active: true, scope: "all", guest: false },
      ),
      { initialProps: { projectId: "project-a", query: "rotation" }, wrapper: wrapper(client) },
    );

    await waitFor(() => expect(searchProjectWiki).toHaveBeenCalledWith(WS, "project-a", "rotation", { limit: 50 }));
    await act(async () => firstA.resolve({
      results: [bodyHit({ pageId: "page-a", title: "A private", snippet: "A private excerpt" })],
    }));
    await waitFor(() => expect(result.current.hits.map((hit) => hit.title)).toContain("A private"));

    rerender({ projectId: "project-a", query: "next" });
    await waitFor(() => expect(searchProjectWiki).toHaveBeenCalledWith(WS, "project-a", "next", { limit: 50 }));
    rerender({ projectId: "project-b", query: "next" });

    expect(result.current.projectId).toBe("project-b");
    expect(result.current.hits.map((hit) => hit.title)).toEqual(["B current"]);
    expect(result.current.hits.some((hit) => hit.title.includes("A ") || hit.snippet?.includes("A "))).toBe(false);

    await act(async () => lateA.resolve({
      results: [bodyHit({ pageId: "page-a-late", title: "A late", snippet: "A late excerpt" })],
    }));
    expect(result.current.hits.map((hit) => hit.title)).toEqual(["B current"]);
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
