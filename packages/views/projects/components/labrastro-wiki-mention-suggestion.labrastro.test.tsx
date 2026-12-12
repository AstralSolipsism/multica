import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Editor, Extension } from "@tiptap/core";
import { EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Suggestion } from "@tiptap/suggestion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, setApiInstance, type ApiClient, type WikiTree } from "@multica/core/api";
import { docKeys } from "@multica/core/docs";
import { issueKeys } from "@multica/core/issues/queries";
import { projectKeys } from "@multica/core/projects/queries";
import { createMentionSuggestion, type MentionItem } from "../../editor/extensions/mention-suggestion";
import { SuggestionTriggerArmingExtension } from "../../editor/extensions/suggestion-trigger-arming";
import { renderWithI18n } from "../../test/i18n";
import { collectCachedWikiMentions, mergeCachedWikiMentions } from "./labrastro-wiki-mention-suggestion";

vi.mock("@multica/core/platform", async (original) => ({
  ...(await original<object>()),
  getCurrentWsId: () => "ws-1",
}));
vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(vi.fn(), { getState: () => ({ user: { id: "u1" } }) }),
}));
vi.mock("@multica/core/issue-statuses/hooks", () => ({
  useIssueStatuses: () => ({ iconOf: () => null, colorOf: () => null }),
}));
vi.mock("../../common/actor-avatar", () => ({ ActorAvatar: () => null }));

const PROJECT_A = "11111111-1111-4111-8111-111111111111";
const PROJECT_B = "22222222-2222-4222-8222-222222222222";

const getProjectWikiTree = vi.fn();
const listDocTree = vi.fn();
let qc: QueryClient;
let editor: Editor | undefined;

const treeA: WikiTree = {
  pages: [
    {
      id: "p1",
      slug: "arch",
      title: "架构设计",
      parentId: null,
      position: 0,
      archivedAt: null,
      currentRevisionNumber: 1,
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-11-02T00:00:00Z",
      depth: 1,
      revisionCount: 1,
      sections: [],
      tags: [],
      aliases: [],
      current: null,
    },
    {
      id: "p2",
      slug: "old",
      title: "已归档页面",
      parentId: null,
      position: 1,
      archivedAt: "2026-11-01T00:00:00Z",
      currentRevisionNumber: 1,
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-11-01T00:00:00Z",
      depth: 1,
      revisionCount: 1,
      sections: [],
      tags: [],
      aliases: [],
      current: null,
    },
  ],
  limits: { maxDepth: 6, maxPages: 500 },
};

beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  getProjectWikiTree.mockReset();
  listDocTree.mockReset().mockResolvedValue({ folders: [], docs: [] });
  qc.setQueryData(docKeys.tree("ws-1"), { folders: [], docs: [] });
  qc.setQueryData(projectKeys.list("ws-1"), {
    projects: [
      { id: PROJECT_A, title: "星云平台", status: "in_progress", archived_at: null },
      { id: PROJECT_B, title: "风控引擎", status: "in_progress", archived_at: null },
    ],
    total: 2,
  });
  setApiInstance({
    getProjectWikiTree,
    listDocTree,
    searchIssues: vi.fn().mockResolvedValue({ issues: [] }),
    searchProjects: vi.fn().mockResolvedValue({ projects: [] }),
  } as unknown as ApiClient);
});

afterEach(() => {
  act(() => editor?.destroy());
  editor = undefined;
  cleanup();
  qc.clear();
});

describe("wiki @-mention suggestion", () => {
  it("matches cached pages by title/project/pinyin and prefetches only the single active project", async () => {
    qc.setQueryData(projectKeys.wikiTree("ws-1", PROJECT_A, false), treeA);
    qc.setQueryData(issueKeys.detail("ws-1", "issue-b"), {
      id: "issue-b",
      identifier: "OL-10",
      project_id: PROJECT_B,
    });
    getProjectWikiTree.mockRejectedValue(
      new ApiError("engineering disabled", 409, "Conflict", { code: "engineering_disabled" }),
    );

    const suggestion = createMentionSuggestion(qc, {
      getWikiActiveProjectId: () => PROJECT_B,
    });
    const byPinyin = suggestion.items!({ query: "jgsj", editor: {} as never, signal: new AbortController().signal }) as MentionItem[];
    expect(byPinyin).toContainEqual({
      id: `${PROJECT_A}/arch`,
      label: "架构设计",
      type: "wiki",
      description: "星云平台",
    });
    expect(byPinyin.some((item) => item.label === "已归档页面")).toBe(false);
    await waitFor(() => expect(getProjectWikiTree).toHaveBeenCalledTimes(1));
    expect(getProjectWikiTree).toHaveBeenCalledWith("ws-1", PROJECT_B, { sections: false });

    // Second @ with cached 409 engineering_disabled must not storm or retry.
    await waitFor(() =>
      expect(qc.getQueryState(projectKeys.wikiTree("ws-1", PROJECT_B, false))?.status).toBe("error"),
    );
    suggestion.items!({ query: "架构", editor: {} as never, signal: new AbortController().signal });
    expect(getProjectWikiTree).toHaveBeenCalledTimes(1);
  });

  it("refreshes an open @ menu when the active project wiki tree arrives", async () => {
    let resolveTree!: (value: WikiTree) => void;
    getProjectWikiTree.mockReturnValue(new Promise((resolve) => { resolveTree = resolve; }));

    const suggestion = createMentionSuggestion(qc, {
      getWikiActiveProjectId: () => PROJECT_A,
    });
    const probe = Extension.create({
      name: "wikiMentionProbe",
      addProseMirrorPlugins() {
        return [Suggestion({ ...suggestion, editor: this.editor })];
      },
    });
    editor = new Editor({ extensions: [StarterKit, SuggestionTriggerArmingExtension, probe], content: "" });
    renderWithI18n(
      <QueryClientProvider client={qc}>
        <EditorContent editor={editor} />
      </QueryClientProvider>,
      { locale: "zh-Hans" },
    );

    await act(async () => {
      editor!.commands.focus("end");
      const { from, to } = editor!.state.selection;
      const handled = editor!.view.someProp("handleTextInput", (fn) =>
        fn(editor!.view, from, to, "@", () => editor!.state.tr.insertText("@", from, to)),
      );
      if (!handled) editor!.view.dispatch(editor!.state.tr.insertText("@", from, to));
    });
    expect(getProjectWikiTree).toHaveBeenCalledOnce();

    await act(async () => resolveTree(treeA));
    expect(await screen.findByText("基线 Wiki")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /架构设计/ })).toBeInTheDocument();

    // Archiving the page in the active full tree while the @ menu is open removes it.
    const archivedTreeA: WikiTree = {
      ...treeA,
      pages: treeA.pages.map((page) =>
        page.slug === "arch"
          ? { ...page, archivedAt: "2026-12-09T04:15:00Z" }
          : page,
      ),
    };
    await act(async () => {
      await qc.invalidateQueries({ queryKey: projectKeys.wikiRoot("ws-1", PROJECT_A) });
      qc.setQueryData(projectKeys.wikiTree("ws-1", PROJECT_A, true), archivedTreeA);
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /架构设计/ })).toBeNull(),
    );
  });

  it("picks each project's latest valid tree snapshot so archived pages vanish without refetching other projects", async () => {
    const archivedTreeA: WikiTree = {
      ...treeA,
      pages: treeA.pages.map((page) =>
        page.slug === "arch"
          ? { ...page, archivedAt: "2026-12-09T04:15:00Z" }
          : page,
      ),
    };
    // Stale light tree cached first (e.g. from an earlier @ on an issue), then
    // invalidated and superseded by the active full tree after archiving.
    qc.setQueryData(projectKeys.wikiTree("ws-1", PROJECT_A, false), treeA);
    await qc.invalidateQueries({ queryKey: projectKeys.wikiRoot("ws-1", PROJECT_A) });
    qc.setQueryData(projectKeys.wikiTree("ws-1", PROJECT_A, true), archivedTreeA);

    expect(collectCachedWikiMentions(qc, "ws-1", "架构", PROJECT_A)).toEqual([]);

    // Active-project prefetch cap still holds: fresh full tree needs 0 fetches
    // for PROJECT_A and never prefetches non-active PROJECT_B.
    const suggestion = createMentionSuggestion(qc, {
      getWikiActiveProjectId: () => PROJECT_A,
    });
    const items = suggestion.items!({
      query: "架构",
      editor: {} as never,
      signal: new AbortController().signal,
    }) as MentionItem[];
    expect(items.some((item) => item.id === `${PROJECT_A}/arch`)).toBe(false);
    expect(getProjectWikiTree).not.toHaveBeenCalled();

    // Context-mode refresh drops stale search hits while preserving curated current items.
    const currentItem: MentionItem = {
      id: `${PROJECT_B}/overview`,
      label: "当前页",
      type: "wiki",
      group: "current",
    };
    const merged = mergeCachedWikiMentions(
      qc,
      "ws-1",
      [currentItem, { id: `${PROJECT_A}/arch`, label: "架构设计", type: "wiki" }],
      "架构",
      PROJECT_A,
      true,
    );
    expect(merged).toEqual([currentItem]);
  });
});
