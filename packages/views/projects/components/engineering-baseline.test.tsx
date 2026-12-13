import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance, ApiError } from "@multica/core/api";
import { issueKeys } from "@multica/core/issues/queries";
import { toast } from "sonner";
import type { ApiClient } from "@multica/core/api/client";
import type { WikiPageRead, WikiTree } from "@multica/core/api";
import { renderWithI18n } from "../../test/i18n";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { EngineeringBaselineWiki } from "./engineering-baseline";
import { WikiSearchPalette } from "./engineering-baseline-search";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), mockRestore: vi.fn() } }));
vi.mock("./engineering-baseline-graph", () => ({
  WikiGlobalGraph: () => <div data-testid="wiki-global-graph" />,
  WikiLocalGraph: () => <div data-testid="wiki-local-graph" />,
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "11111111-1111-4111-8111-111111111111" }));
vi.mock("@multica/core/workspace/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/workspace/hooks")>();
  return {
    ...actual,
    useActorName: () => ({ getActorName: (type: string, id: string) => (type === "agent" ? `Agent ${id}` : "Owner") }),
  };
});
vi.mock("../../rich-content/rich-code-block", () => ({
  isRichFenceLanguage: (language: string) => language === "mermaid" || language === "html",
  shouldUpgradeFence: (language: string | undefined, isFenceClosed: boolean) =>
    (language === "mermaid" || language === "html") && isFenceClosed,
  RichFenceBlock: ({ body }: { body: string }) => <div data-testid="rich-fence">{body}</div>,
  CodeBlockShell: ({ code }: { code: string }) => <pre data-testid="code-shell">{code}</pre>,
  StaticCodeBody: ({ body }: { body: string }) => <code>{body}</code>,
}));
vi.mock("../../issues/components/issue-mention-card", () => ({
  IssueMentionCard: ({ issueId, fallbackLabel }: { issueId: string; fallbackLabel?: string }) => (
    <span data-testid="issue-mention-card">{fallbackLabel ?? issueId}</span>
  ),
}));
vi.mock("../../common/actor-avatar", () => ({
  ActorAvatar: ({ actorType, actorId }: { actorType: string; actorId: string }) => (
    <span data-testid="actor-avatar">{`${actorType}:${actorId}`}</span>
  ),
}));

const WS = "11111111-1111-4111-8111-111111111111";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const PAGE_ID = "44444444-4444-4444-8444-444444444444";
const CHILD_ID = "55555555-5555-4555-8555-555555555555";
const RULES_ID = "66666666-6666-4666-8666-666666666666";

let replace = vi.fn();
let searchParams = new URLSearchParams();
let getProjectWikiTree: Mock;
let getProjectWikiPage: Mock;
let getProjectWikiGraph: Mock;
let writeProjectWikiPage: Mock;
let createProjectWikiPage: Mock;

function tree(): WikiTree {
  return {
    pages: [
      {
        id: PAGE_ID, slug: "overview", title: "项目概览", parentId: null, position: 0,
        archivedAt: null, currentRevisionNumber: 6, createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
        depth: 1, revisionCount: 6, sections: [{ anchor: "rules", title: "Rules", level: 2 }], tags: [], aliases: [],
        current: {
          number: 6, kind: "content", createdAt: "2026-11-01T00:00:00Z", createdByType: "member",
          createdById: "22222222-2222-4222-8222-222222222222", changeSummary: "Tighten rules", sourceIssueId: null,
        },
      },
      {
        id: CHILD_ID, slug: "architecture", title: "架构", parentId: PAGE_ID, position: 0,
        archivedAt: null, currentRevisionNumber: 2, createdAt: "2026-10-02T00:00:00Z", updatedAt: "2026-11-02T00:00:00Z",
        depth: 2, revisionCount: 2, sections: [], tags: [], aliases: [], current: null,
      },
      {
        id: RULES_ID, slug: "rules", title: "规则", parentId: PAGE_ID, position: 1,
        archivedAt: null, currentRevisionNumber: 1, createdAt: "2026-10-03T00:00:00Z", updatedAt: "2026-11-03T00:00:00Z",
        depth: 2, revisionCount: 1, sections: [], tags: [], aliases: [], current: null,
      },
    ],
    limits: { maxDepth: 6, maxPages: 500 },
  };
}

function pageRead(): WikiPageRead {
  return {
    page: {
      id: PAGE_ID, slug: "overview", title: "项目概览", parentId: null, position: 0,
      archivedAt: null, currentRevisionNumber: 6, createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
    },
    revision: {
      id: "rev-1", pageId: PAGE_ID, revisionNumber: 6, revisionKind: "content", title: "项目概览",
      slug: "overview", parentId: null, position: 0, archivedAt: null, contentMarkdown: "# 项目概览\n\n## Rules\n\nSee [[架构]].",
      changeSummary: "Tighten rules", baseRevisionId: null, restoredFromRevisionId: null, sourceIssueId: null,
      createdByType: "member", createdById: "22222222-2222-4222-8222-222222222222", createdByTaskId: null,
      createdAt: "2026-11-01T00:00:00Z",
    },
    contentMarkdown: "# 项目概览\n\n## Rules\n\nSee [[架构]].",
    sections: [], referencedSections: [],
    links: [{ raw: "架构", display: "架构", target: "架构", section: "", kind: "page", state: "resolved", targetSlug: "architecture", sectionAnchor: null, candidates: [] }],
    backlinks: [{ slug: "architecture", title: "架构", sectionAnchor: "", snippet: "引用概览" }],
    relatedIssues: [{ id: "99999999-9999-4999-8999-999999999999", identifier: "OL-1304", title: "Refund policy", status: "blocked", statusCategory: "blocked" }],
    mentionedIssues: [],
    attachments: [],
  };
}

function renderWiki() {
  const adapter = {
    push: vi.fn(), replace, back: vi.fn(),
    pathname: `/acme/projects/${PROJECT}/engineering`,
    searchParams, hash: "", openInNewTab: vi.fn(), getShareableUrl: (path: string) => path,
  } as unknown as NavigationAdapter;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <NavigationProvider value={adapter}>
        <EngineeringBaselineWiki workspaceSlug="acme" workspaceId={WS} projectId={PROJECT} />
      </NavigationProvider>
    </QueryClientProvider>,
    { locale: "zh-Hans" },
  );
}

let moveProjectWikiPage: Mock;
let renameProjectWikiPage: Mock;
let listMembers: Mock;
let listAgents: Mock;
let getAgent: Mock;
let listSquads: Mock;

beforeEach(() => {
  replace = vi.fn();
  searchParams = new URLSearchParams();
  getProjectWikiTree = vi.fn(async () => tree());
  getProjectWikiPage = vi.fn(async () => pageRead());
  getProjectWikiGraph = vi.fn(async () => ({ nodes: [], edges: [] }));
  writeProjectWikiPage = vi.fn(async () => ({ page: pageRead().page, revision: pageRead().revision, rebased: false }));
  createProjectWikiPage = vi.fn(async () => ({ page: tree().pages[1]!, revision: pageRead().revision, rebased: false }));
  moveProjectWikiPage = vi.fn(async () => ({ page: pageRead().page, revision: pageRead().revision, rebased: false }));
  renameProjectWikiPage = vi.fn(async () => ({ page: pageRead().page, revision: pageRead().revision, rebased: false }));
  listMembers = vi.fn(async () => [{ user_id: "22222222-2222-4222-8222-222222222222", name: "Owner" }]);
  listAgents = vi.fn(async () => []);
  getAgent = vi.fn(async (id: string) => ({ id, name: `Agent ${id}` }));
  listSquads = vi.fn(async () => []);
  setApiInstance({
    getProjectWikiTree, getProjectWikiPage, getProjectWikiGraph, writeProjectWikiPage, createProjectWikiPage, moveProjectWikiPage, renameProjectWikiPage,
    listMembers, listAgents, getAgent, listSquads,
  } as unknown as ApiClient);
});

describe("EngineeringBaselineWiki", () => {
  it("uses the tree excerpt without fetching a linked body", async () => {
    const result = tree();
    result.pages[1]!.excerpt = "Cached summary.";
    getProjectWikiTree.mockResolvedValue(result);
    const { container } = renderWiki();
    const chip = await screen.findByRole("button", { name: "架构" });
    fireEvent.pointerEnter(chip);
    fireEvent.focus(chip);
    expect(container.querySelector("[data-wiki-link-preview-snippet]")).toHaveTextContent("Cached summary.");
    expect(getProjectWikiPage.mock.calls.filter((call) => call[2] === "architecture")).toHaveLength(0);
  });

  it.each(["pointerEnter", "focus"])("loads a clean hover excerpt on %s and reuses its cached query", async (interaction) => {
    const read = pageRead();
    read.backlinks[0]!.snippet = "截断边界](mention://issue/9999) __重点__";
    const target = pageRead();
    target.contentMarkdown = "# 架构\n\n> __重点__ 和 _强调_，请 [@Owner](mention://member/me) 看 [[rules|规则]]";
    getProjectWikiPage.mockImplementation(async (_ws, _project, page) => page === "architecture" ? target : read);
    const { container } = renderWiki();
    expect(await screen.findByText("截断边界 重点")).toBeVisible();
    const chip = container.querySelector('[data-wiki-link="architecture"]')!;
    const previewRequests = () => getProjectWikiPage.mock.calls.filter((call) => call[2] === "architecture");
    expect(previewRequests()).toHaveLength(0);
    expect(container.querySelector("[data-wiki-link-preview]")).not.toBeNull();
    expect(container.querySelector("[data-wiki-link-preview-snippet]")).toBeNull();

    if (interaction === "focus") fireEvent.focus(chip);
    else fireEvent.pointerEnter(chip);
    await waitFor(() => expect(container.querySelector("[data-wiki-link-preview-snippet]"))
      .toHaveTextContent("重点 和 强调，请 @Owner 看 规则"));
    expect(container.querySelector("[data-wiki-link-preview-snippet]")?.textContent).not.toContain("mention://");
    expect(previewRequests()).toHaveLength(1);

    fireEvent.pointerEnter(chip);
    fireEvent.focus(chip);
    expect(previewRequests()).toHaveLength(1);
  });

  it("keeps the focused wikilink mounted while its deferred preview resolves", async () => {
    const read = pageRead();
    const target = pageRead();
    target.contentMarkdown = "# 架构\n\nDeferred summary.";
    const preview = Promise.withResolvers<WikiPageRead>();
    getProjectWikiPage.mockImplementation(async (_ws, _project, page) => page === "architecture" ? preview.promise : read);
    const { container } = renderWiki();
    const chip = (await screen.findByRole("button", { name: "架构" })) as HTMLButtonElement;
    chip.focus();
    await waitFor(() => expect(getProjectWikiPage.mock.calls.filter((call) => call[2] === "architecture")).toHaveLength(1));

    preview.resolve(target);
    await waitFor(() => expect(container.querySelector("[data-wiki-link-preview-snippet]"))
      .toHaveTextContent("Deferred summary."));
    expect(container.querySelector('[data-wiki-link="architecture"]')).toBe(chip);
    expect(chip).toHaveFocus();
  });

  it("unsubscribes removed preview targets before save invalidation and retains their cached data", async () => {
    const initial = pageRead();
    const target = pageRead();
    target.contentMarkdown = "# 架构\n\nCached summary.";
    const withoutLink = pageRead();
    withoutLink.contentMarkdown = "No outgoing links.";
    withoutLink.revision.contentMarkdown = withoutLink.contentMarkdown;
    withoutLink.links = [];
    let current = initial;
    getProjectWikiPage.mockImplementation(async (_ws, _project, page) => page === "architecture" ? target : current);
    const { container } = renderWiki();
    const chip = (await screen.findByRole("button", { name: "架构" })) as HTMLButtonElement;
    fireEvent.pointerEnter(chip);
    await waitFor(() => expect(container.querySelector("[data-wiki-link-preview-snippet]"))
      .toHaveTextContent("Cached summary."));
    const previewRequests = () => getProjectWikiPage.mock.calls.filter((call) => call[2] === "architecture");
    expect(previewRequests()).toHaveLength(1);

    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    let source = (await screen.findByTestId("wiki-editor-source")) as HTMLTextAreaElement;
    fireEvent.change(source, { target: { value: withoutLink.contentMarkdown } });
    current = withoutLink;
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    await screen.findByText("No outgoing links.");
    expect(previewRequests()).toHaveLength(1);

    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    source = (await screen.findByTestId("wiki-editor-source")) as HTMLTextAreaElement;
    fireEvent.change(source, { target: { value: initial.contentMarkdown } });
    current = initial;
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    const restored = (await screen.findByRole("button", { name: "架构" })) as HTMLButtonElement;
    fireEvent.focus(restored);
    expect(container.querySelector("[data-wiki-link-preview-snippet]")).toHaveTextContent("Cached summary.");
  });

  it("cleans truncated mention destinations in body search results", async () => {
    const searchProjectWiki = vi.fn(async () => ({ results: [{
      pageId: PAGE_ID, slug: "overview", title: "项目概览", sectionAnchor: "rules", sectionTitle: "Rules", match: "body",
      snippet: "截断边界](mention://issue/9999) needle __重点__", score: 1,
    }] }));
    setApiInstance({ searchProjectWiki } as unknown as ApiClient);
    const { container } = renderWithI18n(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <WikiSearchPalette wsId={WS} projectId={PROJECT} pages={[]} open onOpenChange={vi.fn()} onJump={vi.fn()} />
    </QueryClientProvider>);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "needle" } });
    expect(await screen.findByText("截断边界 needle 重点")).toBeVisible();
    expect(searchProjectWiki).toHaveBeenCalled();
    expect(container.textContent).not.toContain("mention://");
  });

  it("renders the tree, reader meta, wikilink chip, backlink footer and outline", async () => {
    renderWiki();
    expect(await screen.findByRole("button", { name: "历史版本（6）" })).toBeInTheDocument(); // meta line loaded
    expect(document.querySelector('[data-wiki-tree-page="overview"]')).not.toBeNull();
    // The child row appears once its parent expands.
    fireEvent.click(screen.getByRole("button", { name: '展开或收起 "项目概览"' }));
    expect(document.querySelector('[data-wiki-tree-page="architecture"]')).not.toBeNull();
    expect(await screen.findByRole("heading", { name: "Rules" })).toHaveAttribute("id", "s-rules");
    expect(screen.getByRole("button", { name: "历史版本（6）" })).toBeInTheDocument();
    expect(screen.getByText("引用概览")).toBeInTheDocument(); // backlink card
    expect(screen.getByText("OL-1304")).toBeInTheDocument(); // related issue chip
    expect(screen.getByLabelText("On this page")).toBeInTheDocument();
  });

  it("scrolls the outline to the host section instead of a duplicate embedded heading", async () => {
    const read = pageRead();
    read.contentMarkdown = "![[architecture#Rules]]\n\n## Rules\n\nHost rules";
    read.revision.contentMarkdown = read.contentMarkdown;
    read.links = [{ raw: "architecture#Rules", display: "架构", target: "architecture", section: "Rules", kind: "page", state: "resolved", targetSlug: "architecture", sectionAnchor: "Rules", candidates: [] }];
    const target = pageRead();
    target.page = { ...target.page, id: CHILD_ID, slug: "architecture", title: "架构" };
    target.contentMarkdown = "## Rules\n\nEmbedded rules";
    target.revision.contentMarkdown = target.contentMarkdown;
    target.links = [];
    getProjectWikiPage.mockImplementation(async (_ws, _project, slug) => slug === "architecture" ? target : read);
    renderWiki();
    expect(await screen.findByText("Embedded rules")).toBeInTheDocument();
    const headings = screen.getAllByRole("heading", { name: "Rules" });
    expect(headings).toHaveLength(2);
    expect(headings[0]).not.toHaveAttribute("id");
    const host = document.getElementById("s-rules");
    expect(host).toBe(headings[1]);
    const scrollIntoView = vi.fn();
    host!.scrollIntoView = scrollIntoView;
    const link = within(screen.getByLabelText("On this page")).getByRole("link", { name: "Rules" });
    fireEvent.click(link);
    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ behavior: "smooth" });
  });

  it("keeps an archived page's history and rollback bound to the requested slug", async () => {
    const archivedTree = tree();
    archivedTree.pages[1]!.archivedAt = "2026-11-24T00:00:00Z";
    archivedTree.pages[1]!.currentRevisionNumber = 4;
    archivedTree.pages[1]!.revisionCount = 4;
    getProjectWikiTree.mockResolvedValue(archivedTree);
    searchParams = new URLSearchParams("tab=wiki&page=architecture&history=1&rev=2");
    const getProjectWikiPageRevision = vi.fn(async (_ws: string, _project: string, _slug: string, number: number) => ({
      page: archivedTree.pages[1], revision: { ...pageRead().revision, id: `revision-${number}`, revisionNumber: number, contentMarkdown: `Architecture ${number}` },
    }));
    const rollbackProjectWikiPage = vi.fn(async () => null);
    setApiInstance({
      getProjectWikiTree, getProjectWikiPage, getProjectWikiGraph, writeProjectWikiPage, createProjectWikiPage, moveProjectWikiPage, renameProjectWikiPage,
      getProjectWikiPageRevision,
      getProjectWikiPageHistory: vi.fn(async () => ({ revisions: [{ ...pageRead().revision, revisionNumber: 2 }], hasMore: false, nextBefore: null })),
      rollbackProjectWikiPage,
    } as unknown as ApiClient);
    renderWiki();

    await waitFor(() => expect(document.querySelector('[data-wiki-history-item="2"]')).not.toBeNull());
    expect(getProjectWikiPageRevision).toHaveBeenCalledWith(WS, PROJECT, "architecture", 2);
    fireEvent.click(document.querySelector("[data-wiki-rollback]")!);
    fireEvent.click(screen.getByRole("button", { name: /^回滚$/ }));
    await waitFor(() => expect(rollbackProjectWikiPage).toHaveBeenCalledWith(WS, PROJECT, "architecture", expect.objectContaining({ revisionNumber: 2 })));
  });

  it("uses the real conflict revision when shared blank-page creation fails", async () => {
    (toast.error as Mock).mockClear();
    createProjectWikiPage.mockRejectedValueOnce(new ApiError("conflict", 409, "Conflict", {
      code: "baseline_conflict",
      current: { revision_number: 9, kind: "content", created_at: "2026-11-02T00:00:00Z", created_by_type: "agent", created_by_id: RULES_ID, change_summary: "Agent edit", source_issue_id: null },
    }));
    renderWiki();
    fireEvent.click(await screen.findByRole("button", { name: "新建页面" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("页面已被他人更新到 v9，已刷新，请重试。"));
  });

  it("opens a deep-linked revision, hides the outline rail and docks rollback in the Diff toolbar", async () => {
    searchParams = new URLSearchParams("tab=wiki&page=overview&history=1&rev=4");
    const getProjectWikiPageRevision = vi.fn(async (_ws: string, _project: string, _page: string, revision: number) => ({
      page: pageRead().page,
      revision: { ...pageRead().revision, id: `revision-${revision}`, revisionNumber: revision, contentMarkdown: `Revision ${revision}` },
    }));
    setApiInstance({
      getProjectWikiTree, getProjectWikiPage, getProjectWikiGraph, writeProjectWikiPage, createProjectWikiPage, moveProjectWikiPage, renameProjectWikiPage,
      getProjectWikiPageRevision,
      getProjectWikiPageHistory: vi.fn(async () => ({ revisions: [{ ...pageRead().revision, revisionNumber: 4 }], hasMore: false, nextBefore: null })),
    } as unknown as ApiClient);
    renderWiki();

    await waitFor(() => expect(getProjectWikiPageRevision).toHaveBeenCalledWith(WS, PROJECT, "overview", 4));
    await waitFor(() => expect(document.querySelector('[data-wiki-history-item="4"]')).not.toBeNull());
    expect(document.querySelector('[data-wiki-history-item="4"]')?.className).toContain("border-border");
    expect(document.querySelector("[data-wiki-outline-column]")?.className).toContain("hidden");
    expect(document.querySelector("[data-wiki-rollback]")?.closest(".sticky")).not.toBeNull();
    expect(document.querySelector("[data-wiki-rollback]")?.parentElement?.className).toContain("ml-auto");
    expect(document.querySelector("[data-wiki-open-history]")).toBeNull();
    expect(screen.getByRole("button", { name: "← 返回页面" }).querySelector("svg")).toBeNull();
  });

  it.each([
    { name: "history wikilink rendering", before: "See [[architecture|认证]] now.", after: "See [[rules|认证]] now.", links: true },
    { name: "history blank-line source change", before: "First paragraph\n\nSecond paragraph", after: "First paragraph\n\n\nSecond paragraph", links: false },
  ])("independent production entry: $name", async ({ before, after, links }) => {
    const getProjectWikiPageRevision = vi.fn(async (_ws: string, _project: string, _page: string, revision: number) => ({
      page: pageRead().page,
      revision: { ...pageRead().revision, id: `revision-${revision}`, revisionNumber: revision, contentMarkdown: revision === 6 ? after : before },
    }));
    setApiInstance({
      getProjectWikiTree, getProjectWikiPage, getProjectWikiGraph, writeProjectWikiPage, createProjectWikiPage, moveProjectWikiPage, renameProjectWikiPage,
      getProjectWikiPageRevision,
      getProjectWikiPageHistory: vi.fn(async () => ({ revisions: [pageRead().revision], hasMore: false, nextBefore: null })),
    } as unknown as ApiClient);
    renderWiki();
    fireEvent.click(await screen.findByRole("button", { name: "历史版本（6）" }));
    await waitFor(() => expect(getProjectWikiPageRevision).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.querySelector('[data-wiki-history] [data-wiki-diff-view]')).not.toBeNull());
    const rich = document.querySelector('[data-wiki-history] [data-wiki-diff-view]')!;
    if (links) {
      await waitFor(() => expect(rich.querySelector("[data-wiki-diff-mod]")).not.toBeNull());
      expect(rich.textContent).not.toContain("[[");
      const visible = rich.querySelector('[data-wiki-diff-mod] > div:not([hidden])')!;
      expect(visible.querySelector('[data-wiki-link="architecture"]')).not.toBeNull();
      expect(visible.querySelector('[data-wiki-link="rules"]')).not.toBeNull();

      fireEvent.click(screen.getByRole("tab", { name: "此版本预览" }));
      const preview = document.querySelector('[data-wiki-history] [data-wiki-markdown]')!;
      expect(preview.textContent).not.toContain("[[");
      expect(preview.querySelector('[data-wiki-link="architecture"]')).toBeNull();
      fireEvent.click(preview.querySelector('[data-wiki-link="rules"]')!);
      expect(replace).toHaveBeenCalledWith(expect.stringContaining("page=rules"));
    } else {
      expect(rich.querySelector("[data-wiki-diff-mod], [data-wiki-diff-add], [data-wiki-diff-del], [data-wiki-diff-mod-fallback]")).not.toBeNull();
      expect(document.querySelector("[data-wiki-diff-summary]")?.textContent).toMatch(/[1-9]\d*/);
    }
  });

  it("resolves draft wikilinks from the page tree in the editor preview", async () => {
    renderWiki();
    await screen.findByRole("button", { name: "历史版本（6）" });
    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    const source = (await screen.findByTestId("wiki-editor-source")) as HTMLTextAreaElement;
    fireEvent.change(source, { target: { value: "See [[architecture|认证]] and [[rules|规范]]." } });
    const editor = screen.getByTestId("wiki-editor-source").closest("[data-wiki-editor]")!;
    fireEvent.click(within(editor as HTMLElement).getByRole("tab", { name: "预览" }));
    const preview = editor.querySelector("[data-wiki-markdown]")!;
    expect(preview.textContent).not.toContain("[[");
    expect(preview.querySelector('[data-wiki-link="architecture"]')?.textContent).toBe("认证");
    expect(preview.querySelector('[data-wiki-link="rules"]')?.textContent).toBe("规范");
  });

  it("resolves historical and latest wikilinks in both 409 conflict views", async () => {
    const initial = pageRead();
    initial.contentMarkdown = "See [[architecture|认证]] now.";
    initial.revision.contentMarkdown = initial.contentMarkdown;
    initial.links = [];
    getProjectWikiPage.mockResolvedValue(initial);
    writeProjectWikiPage.mockRejectedValueOnce(new ApiError("conflict", 409, "Conflict", {
      code: "baseline_conflict",
      current: {
        revision_number: 7, kind: "content", created_at: "2026-11-02T00:00:00Z",
        created_by_type: "agent", created_by_id: "66666666-6666-4666-8666-666666666666", change_summary: "Agent edit", source_issue_id: null,
      },
    }));
    renderWiki();
    await screen.findByRole("button", { name: "历史版本（6）" });
    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    const source = (await screen.findByTestId("wiki-editor-source")) as HTMLTextAreaElement;
    const draft = "Draft [[architecture|草稿]].";
    fireEvent.change(source, { target: { value: draft } });
    const latest = pageRead();
    latest.contentMarkdown = "See [[rules|认证]] now.";
    latest.revision.revisionNumber = 7;
    latest.revision.contentMarkdown = latest.contentMarkdown;
    latest.links = [];
    getProjectWikiPage.mockResolvedValue(latest);
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    const panel = await screen.findByTestId("wiki-editor-conflict", {}, { timeout: 4000 });
    fireEvent.click(screen.getByRole("button", { name: "查看对方改了什么" }));
    await waitFor(() => expect(panel.querySelector("[data-wiki-diff-mod]")).not.toBeNull());
    const conflictDiff = panel.querySelector("[data-wiki-diff-view]")!;
    expect(conflictDiff.textContent).not.toContain("[[");
    const visible = conflictDiff.querySelector('[data-wiki-diff-mod] > div:not([hidden])')!;
    expect(visible.querySelector('[data-wiki-link="architecture"]')).not.toBeNull();
    expect(visible.querySelector('[data-wiki-link="rules"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "载入最新并保留草稿" }));
    const compare = await screen.findByTestId("wiki-editor-compare");
    expect(compare.textContent).not.toContain("[[");
    expect(compare.querySelector('[data-wiki-link="architecture"]')?.textContent).toBe("草稿");
    expect(screen.getByTestId("wiki-editor-latest").querySelector('[data-wiki-link="rules"]')?.textContent).toBe("认证");
  });

  it("edits the page and saves with the current tree base revision number", async () => {
    renderWiki();
    await screen.findByRole("heading", { name: "Rules" });
    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    const source = (await screen.findByTestId("wiki-editor-source")) as HTMLTextAreaElement;
    fireEvent.change(source, { target: { value: "# 项目概览\n\n## Rules\n\nNew body." } });
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    await waitFor(() => expect(writeProjectWikiPage).toHaveBeenCalledExactlyOnceWith(
      WS, PROJECT, "overview",
      expect.objectContaining({ baseRevisionNumber: 6, contentMarkdown: "# 项目概览\n\n## Rules\n\nNew body.", changeSummary: expect.any(String) }),
    ));
  });

  it("shows the three-path conflict panel on a 409 and rebases the draft onto current", async () => {
    writeProjectWikiPage.mockRejectedValueOnce(new ApiError("conflict", 409, "Conflict", {
      code: "baseline_conflict",
      current: {
        revision_number: 7, kind: "content", created_at: "2026-11-02T00:00:00Z",
        created_by_type: "agent", created_by_id: "66666666-6666-4666-8666-666666666666", change_summary: "Agent edit", source_issue_id: null,
      },
    }));
    renderWiki();
    await screen.findByRole("heading", { name: "Rules" });
    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    const source = (await screen.findByTestId("wiki-editor-source")) as HTMLTextAreaElement;
    const draft = "# 项目概览\n\n## Rules\n\nConflicting draft.";
    fireEvent.change(source, { target: { value: draft } });
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    const panel = await screen.findByTestId("wiki-editor-conflict", {}, { timeout: 4000 });
    expect(panel).toHaveTextContent("409");
    // The draft is still in the textarea — nothing was lost.
    expect(source).toHaveValue(draft);

    fireEvent.click(screen.getByRole("button", { name: /载入最新并保留草稿|Load latest/i }));
    // Loading the latest is async (page read); the side-by-side compare view
    // replaces the conflict panel and the footer base becomes v7.
    await waitFor(() => expect(screen.queryByTestId("wiki-editor-conflict")).not.toBeInTheDocument());
    expect(screen.getByTestId("wiki-editor-compare")).toBeInTheDocument();
    expect(screen.getByTestId("wiki-editor-compare")).toHaveTextContent("最新版本 v7");
    expect(screen.getByText("基于 v7 · 保存即发布 v8", { exact: false })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    await waitFor(() => expect(writeProjectWikiPage).toHaveBeenCalledTimes(2));
    expect(writeProjectWikiPage).toHaveBeenLastCalledWith(
      WS, PROJECT, "overview",
      expect.objectContaining({ baseRevisionNumber: 7, contentMarkdown: draft }),
    );
  });

  it("仍然覆盖 retries the write with the conflicted current revision as base", async () => {
    writeProjectWikiPage.mockRejectedValueOnce(new ApiError("conflict", 409, "Conflict", {
      code: "baseline_conflict",
      current: {
        revision_number: 7, kind: "content", created_at: "2026-11-02T00:00:00Z",
        created_by_type: "agent", created_by_id: "66666666-6666-4666-8666-666666666666", change_summary: "Agent edit", source_issue_id: null,
      },
    }));
    renderWiki();
    await screen.findByRole("heading", { name: "Rules" });
    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    const source = (await screen.findByTestId("wiki-editor-source")) as HTMLTextAreaElement;
    const draft = "# 项目概览\n\n## Rules\n\nOverwrite draft.";
    fireEvent.change(source, { target: { value: draft } });
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    await screen.findByTestId("wiki-editor-conflict", {}, { timeout: 4000 });
    // First attempt carried the editor's original base (6, from the read).
    expect(writeProjectWikiPage).toHaveBeenLastCalledWith(
      WS, PROJECT, "overview",
      expect.objectContaining({ baseRevisionNumber: 6, contentMarkdown: draft }),
    );
    fireEvent.click(screen.getByRole("button", { name: "仍然覆盖" }));
    await waitFor(() => expect(writeProjectWikiPage).toHaveBeenCalledTimes(2));
    // The retry must rebase onto the conflicted current revision (7), never
    // the stale base (6) or the tree snapshot's number.
    expect(writeProjectWikiPage).toHaveBeenLastCalledWith(
      WS, PROJECT, "overview",
      expect.objectContaining({ baseRevisionNumber: 7, contentMarkdown: draft }),
    );
  });

  it("creates a child page from the tree hover action and selects it for rename", async () => {
    renderWiki();
    await screen.findByRole("button", { name: "历史版本（6）" });
    fireEvent.click(screen.getByRole("button", { name: '展开或收起 "项目概览"' }));
    const overviewRow = document.querySelector('[data-wiki-tree-page="overview"]') as HTMLElement;
    fireEvent.click(within(overviewRow).getByRole("button", { name: /新建子页面|New child page/i }));
    await waitFor(() => expect(createProjectWikiPage).toHaveBeenCalledExactlyOnceWith(
      WS, PROJECT, expect.objectContaining({ title: expect.any(String), parent: "overview" }),
    ));
    await waitFor(() => expect(replace).toHaveBeenCalledWith(expect.stringContaining("page=architecture")));
  });
  it("derives the editor base from the loaded page read, not the tree snapshot", async () => {
    // Tree says v8 (someone else published), the fresh read returns v7 with
    // the body the editor actually loads: base must follow the READ.
    const read = pageRead();
    read.revision.revisionNumber = 7;
    read.contentMarkdown = "# 项目概览\n\n## Rules\n\nBody v7.";
    getProjectWikiPage.mockResolvedValue(read);
    const treeData = tree();
    treeData.pages[0]!.currentRevisionNumber = 8;
    getProjectWikiTree.mockResolvedValue(treeData);
    renderWiki();
    await screen.findByRole("heading", { name: "Rules" });
    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    const source = (await screen.findByTestId("wiki-editor-source")) as HTMLTextAreaElement;
    expect(source).toHaveValue("# 项目概览\n\n## Rules\n\nBody v7.");
    expect(screen.getByText("基于 v7 · 保存即发布 v8", { exact: false })).toBeInTheDocument();
    fireEvent.change(source, { target: { value: "# 项目概览\n\n## Rules\n\nNew body." } });
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    await waitFor(() => expect(writeProjectWikiPage).toHaveBeenCalledExactlyOnceWith(
      WS, PROJECT, "overview",
      expect.objectContaining({ baseRevisionNumber: 7, contentMarkdown: "# 项目概览\n\n## Rules\n\nNew body." }),
    ));
  });

  it("blocks page switching while the editor is dirty until the user discards", async () => {
    renderWiki();
    await screen.findByRole("heading", { name: "Rules" });
    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    const source = (await screen.findByTestId("wiki-editor-source")) as HTMLTextAreaElement;
    fireEvent.change(source, { target: { value: "# 项目概览\n\n## Rules\n\nUnsaved draft." } });
    // Tree click while dirty: guard dialog, no navigation yet.
    fireEvent.click(screen.getByRole("button", { name: '展开或收起 "项目概览"' }));
    const archRow = await screen.findByText("架构", { selector: '[data-wiki-tree-page="architecture"] button' });
    fireEvent.click(archRow);
    expect(await screen.findByText("有未保存的修改")).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
    // Keep editing: still here.
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    expect(screen.queryByTestId("wiki-leave-discard")).not.toBeInTheDocument();
    // Discard and switch: editor closes and the page navigates.
    fireEvent.click(document.querySelector('[data-wiki-tree-page="architecture"] button[title="架构"]')!);
    fireEvent.click(await screen.findByTestId("wiki-leave-discard"));
    await waitFor(() => expect(replace).toHaveBeenCalledWith(expect.stringContaining("page=architecture")));
    expect(screen.queryByTestId("wiki-editor-source")).not.toBeInTheDocument();
  });

  it("suggests pages for [[ autocomplete and inserts [[slug|标题]]", async () => {
    renderWiki();
    await screen.findByRole("heading", { name: "Rules" });
    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    const source = (await screen.findByTestId("wiki-editor-source")) as HTMLTextAreaElement;
    const typed = "见 [[arc";
    source.focus();
    source.setSelectionRange(source.value.length, source.value.length);
    fireEvent.change(source, { target: { value: typed } });
    const item = await screen.findByText("架构", { selector: '[data-wiki-suggest-item="architecture"]' });
    expect(item).toHaveTextContent("architecture");
    fireEvent.mouseDown(item.querySelector("button") ?? item);
    expect(source).toHaveValue("见 [[architecture|架构]]");
  });

  it("wires the tree ⋯ menu via onClick and demotes to the PREVIOUS sibling", async () => {
    renderWiki();
    await screen.findByRole("button", { name: "历史版本（6）" });
    fireEvent.click(screen.getByRole("button", { name: '展开或收起 "项目概览"' }));
    const rulesRow = document.querySelector('[data-wiki-tree-page="rules"]') as HTMLElement;
    fireEvent.click(within(rulesRow).getByRole("button", { name: '"规则" 更多操作' }));
    // Base UI DropdownMenuItem only forwards onClick — the action must fire.
    fireEvent.click(await screen.findByRole("menuitem", { name: /降为上一页的子页/ }));
    await waitFor(() => expect(moveProjectWikiPage).toHaveBeenCalledExactlyOnceWith(
      WS, PROJECT, "rules",
      expect.objectContaining({ parent: "architecture", after: "first", baseRevisionNumber: 1 }),
    ));
  });

  it("bootstraps all four guide pages from one button and is re-runnable past 409s", async () => {
    const empty = tree();
    empty.pages = [];
    getProjectWikiTree.mockResolvedValue(empty);
    renderWiki();
    fireEvent.click(await screen.findByRole("button", { name: /一键创建基线向导/ }));
    await waitFor(() => expect(createProjectWikiPage).toHaveBeenCalledTimes(4));
    expect(createProjectWikiPage.mock.calls.map((call) => call[2]?.slug)).toEqual(
      ["overview", "domain_rules", "architecture", "exclusions_and_risks"],
    );
    // Re-runnable: a 409 slug-taken on an existing page is skipped, the rest
    // still get created.
    createProjectWikiPage.mockClear();
    createProjectWikiPage.mockImplementation(async (_ws: string, _project: string, input: { slug?: string }) => {
      if (input.slug === "overview") throw new ApiError("taken", 409, "Conflict", { code: "baseline_slug_taken" });
      return { page: pageRead().page, revision: pageRead().revision, rebased: false };
    });
    fireEvent.click(await screen.findByRole("button", { name: /一键创建基线向导/ }));
    await waitFor(() => expect(createProjectWikiPage).toHaveBeenCalledTimes(4));
    expect(createProjectWikiPage.mock.calls.map((call) => call[2]?.slug)).toEqual(
      ["overview", "domain_rules", "architecture", "exclusions_and_risks"],
    );
  });

  const SOURCE_ISSUE_ID = "99999999-9999-4999-8999-999999999999";

  it("echoes the bound source issue and re-sends it on a body-only save", async () => {
    const read = pageRead();
    read.revision.sourceIssueId = SOURCE_ISSUE_ID;
    getProjectWikiPage.mockResolvedValue(read);
    const getIssue = vi.fn(async (id: string) => {
      if (id === SOURCE_ISSUE_ID) return { id: SOURCE_ISSUE_ID, identifier: "OL-1304", title: "Refund policy" };
      return undefined;
    });
    setApiInstance({ getProjectWikiTree, getProjectWikiPage, getProjectWikiGraph, writeProjectWikiPage, createProjectWikiPage, moveProjectWikiPage, renameProjectWikiPage, getIssue } as unknown as ApiClient);
    renderWiki();
    await screen.findByRole("heading", { name: "Rules" });
    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    const sourceInput = await screen.findByTestId("wiki-editor-source-issue");
    await waitFor(() => expect(sourceInput).toHaveValue("OL-1304"));
    fireEvent.change(screen.getByTestId("wiki-editor-source"), { target: { value: "# 项目概览\n\n## Rules\n\nNew body." } });
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    await waitFor(() => expect(writeProjectWikiPage).toHaveBeenCalledExactlyOnceWith(
      WS, PROJECT, "overview",
      expect.objectContaining({ sourceIssueId: SOURCE_ISSUE_ID }),
    ));
  });

  it("saves an explicit null when the source issue is cleared and rejects unknown identifiers", async () => {
    const read = pageRead();
    read.revision.sourceIssueId = SOURCE_ISSUE_ID;
    getProjectWikiPage.mockResolvedValue(read);
    const getIssue = vi.fn(async (id: string) => {
      if (id === SOURCE_ISSUE_ID) return { id: SOURCE_ISSUE_ID, identifier: "OL-1304", title: "Refund policy" };
      return undefined;
    });
    setApiInstance({ getProjectWikiTree, getProjectWikiPage, getProjectWikiGraph, writeProjectWikiPage, createProjectWikiPage, moveProjectWikiPage, renameProjectWikiPage, getIssue } as unknown as ApiClient);
    renderWiki();
    await screen.findByRole("heading", { name: "Rules" });
    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    const sourceInput = await screen.findByTestId("wiki-editor-source-issue");
    await waitFor(() => expect(sourceInput).toHaveValue("OL-1304"));
    // An unknown identifier fails the save with a toast, never a write.
    fireEvent.change(sourceInput, { target: { value: "NOPE-1" } });
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    await waitFor(() => expect(getIssue).toHaveBeenCalledWith("NOPE-1"));
    expect(writeProjectWikiPage).not.toHaveBeenCalled();
    // Clearing the field sends an explicit null instead of dropping the key.
    fireEvent.change(sourceInput, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    await waitFor(() => expect(writeProjectWikiPage).toHaveBeenCalledExactlyOnceWith(
      WS, PROJECT, "overview",
      expect.objectContaining({ sourceIssueId: null }),
    ));
  });

  it("saves a source-issue-only change from the section editor and preserves its binding on body edits", async () => {
    const section = pageRead();
    section.revision.sourceIssueId = SOURCE_ISSUE_ID;
    section.sections = [{ page: "overview", anchor: "rules", title: "Rules", level: 2, contentMarkdown: "## Rules\n\nSee [[架构]]." }];
    getProjectWikiPage.mockImplementation(async (_ws, _project, _page, options) => options?.section ? section : pageRead());
    const replacementId = "88888888-8888-4888-8888-888888888888";
    const getIssue = vi.fn(async (id: string) => id === SOURCE_ISSUE_ID
      ? { id, identifier: "OL-1304", title: "Refund policy" }
      : { id: replacementId, identifier: "OL-1305", title: "Replacement" });
    setApiInstance({ getProjectWikiTree, getProjectWikiPage, getProjectWikiGraph, writeProjectWikiPage, getIssue } as unknown as ApiClient);
    renderWiki();
    await screen.findByRole("heading", { name: "Rules" });
    fireEvent.click(document.querySelector('[data-wiki-edit-section="rules"]')!);
    const input = await screen.findByTestId("wiki-editor-source-issue");
    await waitFor(() => expect(input).toHaveValue("OL-1304"));
    expect(screen.getByTestId("wiki-editor-source")).toHaveValue(section.sections[0]!.contentMarkdown);
    fireEvent.change(input, { target: { value: "OL-1305" } });
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    await waitFor(() => expect(writeProjectWikiPage).toHaveBeenCalledExactlyOnceWith(
      WS, PROJECT, "overview", expect.objectContaining({ section: "rules", sourceIssueId: replacementId, contentMarkdown: section.sections[0]!.contentMarkdown }),
    ));
    await waitFor(() => expect(screen.queryByTestId("wiki-editor-source")).not.toBeInTheDocument());
    fireEvent.click(document.querySelector('[data-wiki-edit-section="rules"]')!);
    await waitFor(() => expect(screen.getByTestId("wiki-editor-source-issue")).toHaveValue("OL-1304"));
    fireEvent.change(screen.getByTestId("wiki-editor-source"), { target: { value: "## Rules\n\nUpdated section." } });
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    await waitFor(() => expect(writeProjectWikiPage).toHaveBeenLastCalledWith(
      WS, PROJECT, "overview", expect.objectContaining({ section: "rules", sourceIssueId: SOURCE_ISSUE_ID, contentMarkdown: "## Rules\n\nUpdated section." }),
    ));
  });

  it("treats typing-then-clearing an empty source issue or retyping the echoed identifier as not dirty", async () => {
    renderWiki();
    await screen.findByRole("heading", { name: "Rules" });
    fireEvent.click(screen.getByTestId("wiki-edit-page"));
    const emptyInput = await screen.findByTestId("wiki-editor-source-issue");
    fireEvent.change(emptyInput, { target: { value: "OL-1" } });
    fireEvent.change(emptyInput, { target: { value: "  " } });
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    expect(writeProjectWikiPage).not.toHaveBeenCalled();
    // Cancel closes cleanly without the discard confirmation because dirty is false.
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByTestId("wiki-editor-source")).not.toBeInTheDocument();

    const read = pageRead();
    read.revision.sourceIssueId = SOURCE_ISSUE_ID;
    getProjectWikiPage.mockResolvedValue(read);
    const getIssue = vi.fn(async (id: string) =>
      id === SOURCE_ISSUE_ID ? { id: SOURCE_ISSUE_ID, identifier: "OL-1304", title: "Refund policy" } : undefined);
    setApiInstance({ getProjectWikiTree, getProjectWikiPage, getProjectWikiGraph, writeProjectWikiPage, createProjectWikiPage, moveProjectWikiPage, renameProjectWikiPage, getIssue } as unknown as ApiClient);
    renderWiki();
    const editButtons = await screen.findAllByTestId("wiki-edit-page");
    fireEvent.click(editButtons.at(-1)!);
    const boundInput = await screen.findByTestId("wiki-editor-source-issue");
    await waitFor(() => expect(boundInput).toHaveValue("OL-1304"));
    fireEvent.change(boundInput, { target: { value: " ol-1304 " } });
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    expect(writeProjectWikiPage).not.toHaveBeenCalled();
  });

  it("renders bare OL-xxx and footer relatedIssues as navigable chips without firing /api/issues fetches or polluting issueKeys.detail", async () => {
    const read = pageRead();
    read.contentMarkdown = "# 项目概览\n\n## Rules\n\n跟踪 OL-1304 与未知 OL-99999，保留 `OL-1304` 代码块。";
    read.revision.contentMarkdown = read.contentMarkdown;
    read.mentionedIssues = [
      { id: "99999999-9999-4999-8999-999999999999", identifier: "OL-1304", title: "Refund policy", status: "blocked", statusCategory: "blocked" },
    ];
    getProjectWikiPage.mockResolvedValue(read);
    const getIssue = vi.fn();
    setApiInstance({
      getProjectWikiTree, getProjectWikiPage, getProjectWikiGraph, getIssue, listMembers, listAgents, getAgent, listSquads,
    } as unknown as ApiClient);

    const adapter = {
      push: vi.fn(), replace, back: vi.fn(),
      pathname: `/acme/projects/${PROJECT}/engineering`,
      searchParams, hash: "", openInNewTab: vi.fn(), getShareableUrl: (path: string) => path,
    } as unknown as NavigationAdapter;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <NavigationProvider value={adapter}>
          <EngineeringBaselineWiki workspaceSlug="acme" workspaceId={WS} projectId={PROJECT} />
        </NavigationProvider>
      </QueryClientProvider>,
      { locale: "zh-Hans" },
    );

    const bodyLinks = await waitFor(() => {
      const links = container.querySelectorAll('[data-wiki-markdown] a[href="/acme/issues/OL-1304"]');
      expect(links).toHaveLength(1);
      return links;
    });
    expect(bodyLinks[0]).toHaveTextContent("OL-1304");
    expect(bodyLinks[0]).toHaveTextContent("Refund policy");
    expect(container.querySelector('[data-wiki-page-footer] a[href="/acme/issues/OL-1304"]')).not.toBeNull();
    expect(container.querySelector('[data-wiki-markdown] a[href*="OL-99999"]')).toBeNull();
    const rulesBody = container.querySelector('[data-wiki-comment-section="rules"] [data-wiki-markdown]');
    expect(rulesBody?.textContent).toContain("OL-99999");
    expect(rulesBody?.querySelector("code")?.textContent).toBe("OL-1304");
    expect(getIssue).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(issueKeys.detail(WS, "99999999-9999-4999-8999-999999999999"))).toBeUndefined();
    // Cold-cache reader renders the member author name without fetching /api/agents or /api/squads.
    await waitFor(() => expect(container.querySelector("[data-wiki-page-meta]")).toHaveTextContent("Owner"));
    expect(listAgents).not.toHaveBeenCalled();
    expect(getAgent).not.toHaveBeenCalled();
    expect(listSquads).not.toHaveBeenCalled();
  });

  it("resolves an agent-authored wiki page via single-agent lookup without calling listAgents and hides 409 tree errors", async () => {
    const agentTree = tree();
    agentTree.pages[0]!.current = {
      ...agentTree.pages[0]!.current!,
      createdByType: "agent",
      createdById: RULES_ID,
    };
    getProjectWikiTree.mockResolvedValueOnce(agentTree);
    getAgent.mockResolvedValueOnce({ id: RULES_ID, name: "Agent Alpha" });
    const { container, unmount } = renderWiki();
    await waitFor(() => expect(container.querySelector("[data-wiki-page-meta]")).toHaveTextContent("Agent Alpha"));
    expect(getAgent).toHaveBeenCalledWith(RULES_ID);
    expect(listAgents).not.toHaveBeenCalled();
    unmount();

    getProjectWikiTree.mockRejectedValueOnce(new ApiError("disabled", 409, "Conflict", { code: "engineering_disabled" }));
    renderWiki();
    await waitFor(() => expect(getProjectWikiTree).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
  });

  it("copies a shareable link to the current wiki page from the reader toolbar", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    renderWiki();
    const copyBtn = await screen.findByRole("button", { name: "复制页面链接" });
    fireEvent.click(copyBtn);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(`/acme/projects/${PROJECT}?tab=wiki&page=overview`),
    );
    expect(toast.success).toHaveBeenCalledWith("链接已复制");
  });
});
