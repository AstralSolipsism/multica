import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance, type WikiLink, type WikiPageRead } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import { renderWithI18n } from "../../test/i18n";
import { WikiMarkdown } from "./engineering-baseline-markdown";
import { EntityAttachmentsProvider } from "../../rich-content/entity-attachments-context";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";

vi.mock("../../rich-content/rich-code-block", () => ({
  isRichFenceLanguage: (language: string) => language === "mermaid" || language === "html",
  shouldUpgradeFence: () => false,
  RichFenceBlock: () => null,
  CodeBlockShell: ({ children }: { children?: React.ReactNode }) => <pre>{children}</pre>,
  StaticCodeBody: ({ body }: { body: string }) => <code>{body}</code>,
}));
vi.mock("../../issues/hooks", () => ({ useResolveIssueIdentifier: () => null }));

const SOURCE = "![[target]]\n\n![[target#Part|流程]]";
const links: WikiLink[] = [
  { raw: "target", display: "Target", target: "target", section: "", kind: "page", state: "resolved", targetSlug: "target", sectionAnchor: null, candidates: [] },
  { raw: "target#Part|流程", display: "流程", target: "target", section: "Part", kind: "page", state: "resolved", targetSlug: "target", sectionAnchor: "Part", candidates: [] },
];

function targetRead(): WikiPageRead {
  return {
    page: { id: "page-target", slug: "target", title: "Target", parentId: null, position: 0, archivedAt: null, currentRevisionNumber: 1, createdAt: "", updatedAt: "" },
    revision: { id: "rev-target", pageId: "page-target", revisionNumber: 1, revisionKind: "content", title: "Target", slug: "target", parentId: null, position: 0, archivedAt: null, contentMarkdown: "", changeSummary: "", baseRevisionId: null, restoredFromRevisionId: null, sourceIssueId: null, createdByType: "agent", createdById: "agent-1", createdByTaskId: null, createdAt: "" },
    contentMarkdown: "# Target\n\n## Part\n\nEmbedded 😀\n\n![[target]]",
    sections: [], referencedSections: [], links: [links[0]!], backlinks: [], relatedIssues: [], mentionedIssues: [], attachments: [],
  };
}

function attachment(url: string): WikiPageRead["attachments"][number] {
  return { id: url, workspace_id: "ws", issue_id: null, comment_id: null, chat_session_id: null, chat_message_id: null, uploader_type: "agent", uploader_id: "agent", filename: "shared.png", url, download_url: url, markdown_url: url, content_type: "image/png", size_bytes: 1, created_at: "2026-12-12T00:00:00Z" };
}

describe("Wiki page transclusion", () => {
  it("dedupes full-page and section reads and never recursively expands depth 1", async () => {
    const getProjectWikiPage = vi.fn(async () => targetRead());
    setApiInstance({ getProjectWikiPage } as unknown as ApiClient);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = renderWithI18n(
      <QueryClientProvider client={client}>
        <WikiMarkdown
          markdown={SOURCE}
          links={links}
          embedContext={{ workspaceId: "ws", projectId: "project", pageSlug: "source", pageMarkdown: SOURCE, autoTargets: new Set(["target"]) }}
        />
      </QueryClientProvider>,
    );
    expect((await screen.findAllByText("Embedded 😀")).length).toBe(2);
    await waitFor(() => expect(getProjectWikiPage).toHaveBeenCalledTimes(1));
    expect(container.querySelectorAll(".border-l-2[data-wiki-comment-source]").length).toBe(2);
    const nested = container.querySelectorAll(".border-l-2[data-wiki-comment-source] button[data-wiki-link='target']");
    expect(nested.length).toBe(2);
    expect(container.querySelectorAll(".border-l-2 .border-l-2")).toHaveLength(0);
  });

  it("uses the resolved section anchor even when the raw link has no #section", async () => {
    const read = targetRead();
    read.contentMarkdown = "## Other\n\nOther text\n\n## Details\n\nOnly details";
    read.revision.contentMarkdown = read.contentMarkdown;
    setApiInstance({ getProjectWikiPage: async () => read } as unknown as ApiClient);
    const link: WikiLink = { raw: "Details", display: "Details", target: "Details", section: "", kind: "page", state: "resolved", targetSlug: "target", sectionAnchor: "Details", candidates: [] };
    renderWithI18n(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <WikiMarkdown markdown="![[Details]]" links={[link]} embedContext={{ workspaceId: "ws", projectId: "project", pageSlug: "source", pageMarkdown: "", autoTargets: new Set(["target"]) }} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Only details")).toBeInTheDocument();
    expect(screen.queryByText("Other text")).not.toBeInTheDocument();
  });

  it("uses the embedded page attachments instead of same-named source attachments", async () => {
    const read = targetRead();
    read.contentMarkdown = "![[shared.png]]";
    read.revision.contentMarkdown = read.contentMarkdown;
    read.attachments = [attachment("https://example.test/target.png")];
    setApiInstance({ getProjectWikiPage: async () => read, getBaseUrl: () => "" } as unknown as ApiClient);
    const navigation = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), pathname: "/acme", searchParams: new URLSearchParams(), hash: "", getShareableUrl: (path: string) => path } as unknown as NavigationAdapter;
    const { container } = renderWithI18n(
      <NavigationProvider value={navigation}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <EntityAttachmentsProvider attachments={[attachment("https://example.test/source.png")]} phase="settled">
          <WikiMarkdown markdown="![[target]]" links={[links[0]!]} embedContext={{ workspaceId: "ws", projectId: "project", pageSlug: "source", pageMarkdown: "", autoTargets: new Set(["target"]) }} />
          </EntityAttachmentsProvider>
        </QueryClientProvider>
      </NavigationProvider>,
    );
    await waitFor(() => expect(container.querySelector("img")).toHaveAttribute("src", "https://example.test/target.png"));
    fireEvent.click(container.querySelector("img")!);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("renders a resolved stage embed as a navigable stage chip", () => {
    const onNavigate = vi.fn();
    const stage: WikiLink = { raw: "stage:2", display: "stage:2", target: "stage:2", section: "", kind: "stage", state: "resolved", targetSlug: null, sectionAnchor: null, candidates: [] };
    renderWithI18n(<WikiMarkdown markdown="![[stage:2]]" links={[stage]} onNavigate={onNavigate} />);
    const button = screen.getByRole("button", { name: "stage:2" });
    expect(button).toHaveClass("bg-brand/10");
    fireEvent.click(button);
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ slug: "stage:2" });
  });
});
