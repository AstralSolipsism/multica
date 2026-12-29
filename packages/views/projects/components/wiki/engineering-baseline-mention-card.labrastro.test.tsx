import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, setApiInstance, type ApiClient, type WikiTree } from "@multica/core/api";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { projectKeys } from "@multica/core/projects/queries";
import { NavigationProvider, type NavigationAdapter } from "../../../navigation";
import { renderWithI18n } from "../../../test/i18n";
import { RichContent } from "../../../rich-content/rich-content";
import { MentionSchema } from "../../../editor/schema/mention";
import { parseWorkspaceEntityLink } from "../../../editor/utils/link-handler";
import { stripMentionMarkdown } from "../../../issues/shared/utils/strip-mention-markdown";
import { plainWikiExcerpt } from "./engineering-baseline-excerpt";
import { parseWikiMentionHref } from "./labrastro-wiki-link";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));

const APP_ORIGIN = "https://app.labrastro.example";
const PROJECT_ID = "8f14e45f-ceea-4d0e-a1a2-9b1c0d3e4f5a";

const getProjectEngineeringConfig = vi.fn();
const getProjectWikiTree = vi.fn();
let qc: QueryClient;

function engineeringConfig(enabled: boolean) {
  return {
    engineering: {
      enabled,
      currentStage: 1,
      modeSummary: "",
      deciderMemberIds: [],
      stages: [],
    },
  };
}

function nav(): NavigationAdapter {
  return {
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    pathname: "/",
    searchParams: new URLSearchParams(),
    hash: "",
    getShareableUrl: (path) => `${APP_ORIGIN}${path}`,
  };
}

function renderRich(content: string) {
  return renderWithI18n(
    <QueryClientProvider client={qc}>
      <WorkspaceSlugProvider slug="acme">
        <NavigationProvider value={nav()}>
          <RichContent content={content} />
        </NavigationProvider>
      </WorkspaceSlugProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  getProjectEngineeringConfig.mockReset().mockResolvedValue(engineeringConfig(true));
  getProjectWikiTree.mockReset();
  setApiInstance({
    getProjectEngineeringConfig,
    getProjectWikiTree,
  } as unknown as ApiClient);
});

afterEach(() => {
  cleanup();
  qc.clear();
});

describe("wiki link parsing and mention codec", () => {
  it("parses mention://wiki hrefs and bare same-origin Wiki URLs via shared entity parser", () => {
    expect(parseWikiMentionHref(`mention://wiki/${PROJECT_ID}/arch#overview`)).toEqual({
      projectId: PROJECT_ID,
      pageSlug: "arch",
      sectionAnchor: "overview",
    });
    expect(parseWikiMentionHref("mention://wiki/not-a-uuid/arch")).toBeNull();

    const bare = `${APP_ORIGIN}/acme/projects/${PROJECT_ID}?tab=wiki&page=arch&section=api&thread=t1`;
    expect(parseWorkspaceEntityLink(bare, APP_ORIGIN)).toEqual({
      kind: "wiki",
      id: PROJECT_ID,
      slug: "acme",
      wiki: {
        projectId: PROJECT_ID,
        pageSlug: "arch",
        sectionAnchor: "api",
        threadId: "t1",
      },
    });
    expect(
      parseWorkspaceEntityLink(
        `${APP_ORIGIN}/acme/projects/${PROJECT_ID}?tab=wiki&page=arch&history=1`,
        APP_ORIGIN,
      ),
    ).toBeNull();
    expect(
      parseWorkspaceEntityLink(
        `${APP_ORIGIN}/acme/projects/${PROJECT_ID}?tab=wiki&page=arch#frag`,
        APP_ORIGIN,
      ),
    ).toBeNull();
  });

  it("round-trips mention://wiki without @ prefix and strips cleanly to plain text", () => {
    const md = `[架构设计](mention://wiki/${PROJECT_ID}/arch#overview)`;
    const token = MentionSchema.config.markdownTokenizer!.tokenize!(md, [], {} as never);
    expect(token).toMatchObject({
      type: "mention",
      attributes: { type: "wiki", id: `${PROJECT_ID}/arch#overview`, label: "架构设计" },
    });
    expect(
      MentionSchema.config.renderMarkdown!(
        { attrs: { type: "wiki", id: `${PROJECT_ID}/arch#overview`, label: "架构设计" } } as never,
        {} as never,
        {} as never,
      ),
    ).toBe(md);
    expect(stripMentionMarkdown(`见 ${md}`)).toBe("见 架构设计");
    expect(plainWikiExcerpt(`见 ${md}`)).toBe("见 架构设计");
  });
});

describe("WikiPageMentionCard in RichContent", () => {
  const sampleTree: WikiTree = {
    pages: [
      {
        id: "p1",
        slug: "arch",
        title: "系统架构",
        parentId: null,
        position: 0,
        archivedAt: null,
        currentRevisionNumber: 2,
        createdAt: "2026-10-01T00:00:00Z",
        updatedAt: "2026-11-01T00:00:00Z",
        depth: 1,
        revisionCount: 2,
        sections: [{ anchor: "api", title: "接口契约", level: 2 }],
        tags: [], aliases: [],
        current: null,
      },
    ],
    limits: { maxDepth: 6, maxPages: 500 },
  };

  it("renders live page and section titles for mention://wiki and bare pasted URLs while leaving custom labels and other workspaces plain", async () => {
    getProjectWikiTree.mockResolvedValue(sampleTree);
    const bare = `${APP_ORIGIN}/acme/projects/${PROJECT_ID}?tab=wiki&page=arch`;
    const otherWs = `${APP_ORIGIN}/other/projects/${PROJECT_ID}?tab=wiki&page=arch`;
    renderRich(
      `[旧标题](mention://wiki/${PROJECT_ID}/arch#api)\n\n${bare}\n\n[自定义文案](${bare})\n\n${otherWs}`,
    );

    const sectionLink = await screen.findByRole("link", { name: "系统架构 § 接口契约" });
    expect(sectionLink).toHaveClass("wiki-mention");
    expect(sectionLink).toHaveAttribute(
      "href",
      `/acme/projects/${PROJECT_ID}?tab=wiki&page=arch&section=api`,
    );

    const pageLink = await screen.findByRole("link", { name: "系统架构" });
    expect(pageLink).toHaveAttribute("href", `/acme/projects/${PROJECT_ID}?tab=wiki&page=arch`);

    const customLink = screen.getByRole("link", { name: "自定义文案" });
    expect(customLink).not.toHaveClass("wiki-mention");
    expect(screen.getByRole("link", { name: otherWs })).not.toHaveClass("wiki-mention");
  });

  it("falls back to fallbackLabel or pageSlug when engineering is disabled even if plain tree returns historical pages", async () => {
    getProjectEngineeringConfig.mockResolvedValue(engineeringConfig(false));
    getProjectWikiTree.mockResolvedValue(sampleTree);
    // Pre-seed cached historical tree as if visited before engineering was disabled.
    qc.setQueryData(projectKeys.wikiTree("ws-1", PROJECT_ID, false), sampleTree);
    qc.setQueryData(projectKeys.wikiTree("ws-1", PROJECT_ID, true), sampleTree);

    renderRich(
      `[引用文案](mention://wiki/${PROJECT_ID}/arch#api)\n\n${APP_ORIGIN}/acme/projects/${PROJECT_ID}?tab=wiki&page=arch`,
    );

    await waitFor(() => expect(getProjectEngineeringConfig).toHaveBeenCalledTimes(1));
    expect(getProjectWikiTree).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "引用文案" })).toHaveClass("wiki-mention");
    expect(screen.getByRole("link", { name: "arch" })).toHaveClass("wiki-mention");
    expect(screen.queryByRole("link", { name: /系统架构/ })).toBeNull();
  });

  it("falls back to citation label when a warm wiki tree fails on refresh", async () => {
    getProjectWikiTree.mockResolvedValueOnce(sampleTree);
    renderRich(`[引用文案](mention://wiki/${PROJECT_ID}/arch)`);

    expect(await screen.findByRole("link", { name: "系统架构" })).toBeInTheDocument();

    getProjectWikiTree.mockRejectedValueOnce(
      new ApiError("engineering disabled", 409, "Conflict", { code: "engineering_disabled" }),
    );
    await act(async () => {
      await qc.invalidateQueries({
        queryKey: projectKeys.wikiTree("ws-1", PROJECT_ID, false),
      });
    });

    // React Query keeps stale `data` on refetch error; the card must still fall back.
    expect(qc.getQueryData(projectKeys.wikiTree("ws-1", PROJECT_ID, false))).toEqual(sampleTree);
    expect(await screen.findByRole("link", { name: "引用文案" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "系统架构" })).toBeNull();
    expect(getProjectWikiTree).toHaveBeenCalledTimes(2);
  });

  it("silently falls back without retrying on cold-cache 409 engineering_disabled", async () => {
    getProjectWikiTree.mockRejectedValue(
      new ApiError("engineering disabled", 409, "Conflict", { code: "engineering_disabled" }),
    );
    renderRich(`[基线总览](mention://wiki/${PROJECT_ID}/overview)`);

    const link = await screen.findByRole("link", { name: "基线总览" });
    expect(link).toHaveAttribute("href", `/acme/projects/${PROJECT_ID}?tab=wiki&page=overview`);
    await waitFor(() => expect(getProjectWikiTree).toHaveBeenCalledTimes(1));
  });
});
