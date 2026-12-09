import { cleanup, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, setApiInstance, type ApiClient, type WikiTree } from "@multica/core/api";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { renderWithI18n } from "../../test/i18n";
import { RichContent } from "../../rich-content/rich-content";
import { MentionSchema } from "../../editor/schema/mention";
import { stripMentionMarkdown } from "../../issues/utils/strip-mention-markdown";
import { plainWikiExcerpt } from "./engineering-baseline-excerpt";
import { parseUnfurlableWikiLink, parseWikiMentionHref } from "./labrastro-wiki-link";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));

const APP_ORIGIN = "https://app.labrastro.example";
const PROJECT_ID = "8f14e45f-ceea-4d0e-a1a2-9b1c0d3e4f5a";

const getProjectWikiTree = vi.fn();
let qc: QueryClient;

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
  getProjectWikiTree.mockReset();
  setApiInstance({ getProjectWikiTree } as unknown as ApiClient);
});

afterEach(() => {
  cleanup();
  qc.clear();
});

describe("wiki link parsing and mention codec", () => {
  it("parses mention://wiki hrefs and unfurlable bare same-workspace URLs while respecting boundaries", () => {
    expect(parseWikiMentionHref(`mention://wiki/${PROJECT_ID}/arch#overview`)).toEqual({
      projectId: PROJECT_ID,
      pageSlug: "arch",
      sectionAnchor: "overview",
    });
    expect(parseWikiMentionHref("mention://wiki/not-a-uuid/arch")).toBeNull();

    const bare = `${APP_ORIGIN}/acme/projects/${PROJECT_ID}?tab=wiki&page=arch&section=api&thread=t1`;
    expect(parseUnfurlableWikiLink(bare, bare, "acme", APP_ORIGIN)).toEqual({
      projectId: PROJECT_ID,
      pageSlug: "arch",
      sectionAnchor: "api",
      threadId: "t1",
    });
    expect(parseUnfurlableWikiLink(bare, "Custom label", "acme", APP_ORIGIN)).toBeNull();
    expect(
      parseUnfurlableWikiLink(
        `${APP_ORIGIN}/other/projects/${PROJECT_ID}?tab=wiki&page=arch`,
        `${APP_ORIGIN}/other/projects/${PROJECT_ID}?tab=wiki&page=arch`,
        "acme",
        APP_ORIGIN,
      ),
    ).toBeNull();
    expect(
      parseUnfurlableWikiLink(
        `${APP_ORIGIN}/acme/projects/${PROJECT_ID}?tab=wiki&page=arch&history=1`,
        `${APP_ORIGIN}/acme/projects/${PROJECT_ID}?tab=wiki&page=arch&history=1`,
        "acme",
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
        current: null,
      },
    ],
    limits: { maxDepth: 6, maxPages: 500 },
  };

  it("renders live page and section titles for mention://wiki and bare pasted URLs", async () => {
    getProjectWikiTree.mockResolvedValue(sampleTree);
    renderRich(
      `[旧标题](mention://wiki/${PROJECT_ID}/arch#api)\n\n${APP_ORIGIN}/acme/projects/${PROJECT_ID}?tab=wiki&page=arch`,
    );

    const sectionLink = await screen.findByRole("link", { name: "系统架构 § 接口契约" });
    expect(sectionLink).toHaveClass("wiki-mention");
    expect(sectionLink).toHaveAttribute(
      "href",
      `/acme/projects/${PROJECT_ID}?tab=wiki&page=arch&section=api`,
    );

    const pageLink = await screen.findByRole("link", { name: "系统架构" });
    expect(pageLink).toHaveAttribute("href", `/acme/projects/${PROJECT_ID}?tab=wiki&page=arch`);
  });

  it("silently falls back without retrying on 409 engineering_disabled", async () => {
    getProjectWikiTree.mockRejectedValue(
      new ApiError("engineering disabled", 409, "Conflict", { code: "engineering_disabled" }),
    );
    renderRich(`[基线总览](mention://wiki/${PROJECT_ID}/overview)`);

    const link = await screen.findByRole("link", { name: "基线总览" });
    expect(link).toHaveAttribute("href", `/acme/projects/${PROJECT_ID}?tab=wiki&page=overview`);
    await waitFor(() => expect(getProjectWikiTree).toHaveBeenCalledTimes(1));
  });
});
