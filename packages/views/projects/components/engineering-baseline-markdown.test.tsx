import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithI18n } from "../../test/i18n";
import { WikiMarkdown } from "./engineering-baseline-markdown";
import type { WikiLink, WikiTreeSection } from "@multica/core/api";

vi.mock("../../rich-content/rich-code-block", () => ({
  extractFenceLanguage: (className: string | undefined) =>
    /(?:^|\s)language-([^\s]+)/.exec(className ?? "")?.[1],
  isRichFenceLanguage: (language: string) => language === "mermaid" || language === "html",
  shouldUpgradeFence: (language: string | undefined, isFenceClosed: boolean) =>
    (language === "mermaid" || language === "html") && isFenceClosed,
  resolveRichFenceMode: (
    language: string | undefined,
    fence: { closed: boolean } | undefined,
    phase: "streaming" | "settled",
  ) => {
    if ((language !== "mermaid" && language !== "html") || !fence) return "code";
    if (fence.closed) return "preview";
    return phase === "streaming" ? "generating" : "code";
  },
  RichFenceBlock: ({ body }: { body: string }) => <div data-testid="rich-fence">{body}</div>,
  CodeBlockShell: ({ code, children }: { code: string; children?: React.ReactNode }) => <pre data-testid="code-shell">{code}{children}</pre>,
  StaticCodeBody: ({ body }: { body: string }) => <code>{body}</code>,
}));
// Bare identifiers route through the shared mention pipeline when mentionedIssues
// is omitted (editor preview, history snapshot, diff view).
const resolveIssueIdentifierMock = vi.fn<(_identifier: string) => null>(() => null);
vi.mock("../../issues/hooks", () => ({
  useResolveIssueIdentifier: (identifier: string) => resolveIssueIdentifierMock(identifier),
}));

const sections: WikiTreeSection[] = [
  { anchor: "billing-ledger", title: "Billing Ledger", level: 2 },
  { anchor: "checkout", title: "Checkout", level: 2 },
];

function link(overrides: Partial<WikiLink>): WikiLink {
  return {
    raw: "Billing Ledger", display: "Billing Ledger", target: "Billing Ledger", section: "",
    kind: "page", state: "resolved", targetSlug: "billing-ledger", sectionAnchor: null, candidates: [],
    ...overrides,
  };
}

describe("WikiMarkdown", () => {
  it("keeps thematic breaks in an already stripped section", () => {
    const { container } = renderWithI18n(<WikiMarkdown stripFrontmatter={false} markdown={"---\nSee: details\n\n---\n"} />);
    expect(container.querySelectorAll("hr")).toHaveLength(2);
    expect(container).toHaveTextContent("See: details");
  });

  it("renders [[wikilinks]] as chips: resolved navigable, missing dashed with create, unknown literal", async () => {
    const onNavigate = vi.fn();
    const onCreateMissing = vi.fn();
    renderWithI18n(
      <WikiMarkdown
        markdown={"Intro with [[Billing Ledger]] and [[Ghost Page]] and [[Unresolved]] links.\n\n## Billing Ledger\n\nOwns invoices."}
        sections={sections}
        links={[
          link({}),
          link({ raw: "Ghost Page", display: "Ghost Page", target: "Ghost Page", state: "missing", targetSlug: null }),
        ]}
        onNavigate={onNavigate}
        onCreateMissing={onCreateMissing}
      />,
    );

    const resolved = screen.getByRole("button", { name: "Billing Ledger" });
    expect(resolved).toHaveClass("wiki-link-chip");
    fireEvent.click(resolved);
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ slug: "billing-ledger" });

    const missing = screen.getByRole("button", { name: "Ghost Page" });
    expect(missing.className).toContain("border-dashed");
    fireEvent.click(missing);
    expect(onCreateMissing).toHaveBeenCalledExactlyOnceWith("Ghost Page");

    // No links data → the raw syntax stays visible instead of a fake chip.
    expect(screen.getByText(/\[\[Unresolved\]\]/)).toBeInTheDocument();
  });

  it("derives heading ids from the tree section anchors", () => {
    renderWithI18n(
      <WikiMarkdown
        markdown={"## Billing Ledger\n\nBody.\n\n## Checkout\n\nBody two."}
        sections={sections}
      />,
    );
    expect(document.getElementById("s-billing-ledger")).not.toBeNull();
    expect(document.getElementById("s-checkout")).not.toBeNull();
  });

  it("upgrades mermaid fences to the rich fence block and keeps code fences copyable", () => {
    renderWithI18n(
      <WikiMarkdown markdown={"```mermaid\nA --> B\n```\n\n```go\nfmt.Println(1)\n```"} />,
    );
    const diagram = screen.getByTestId("rich-fence");
    expect(diagram).toHaveTextContent("A --> B");
    const controls = document.createElement("div");
    controls.className = "mermaid-diagram-zoom";
    const zoomIn = document.createElement("button");
    const clicked = vi.fn();
    zoomIn.onclick = clicked;
    controls.append(document.createElement("button"), zoomIn);
    diagram.append(controls);
    const wheel = { deltaY: -1, cancelable: true };
    expect(fireEvent.wheel(diagram, wheel)).toBe(true);
    expect(fireEvent.wheel(diagram, { ...wheel, ctrlKey: true })).toBe(false);
    expect(fireEvent.wheel(diagram, { ...wheel, metaKey: true })).toBe(false);
    expect(clicked).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("code-shell")).toHaveTextContent("fmt.Println(1)");
  });

  it("keeps inline code as code — [[…]] inside backticks never becomes a chip", () => {
    renderWithI18n(<WikiMarkdown markdown="Run `[[not-a-link]]` now." links={[]} />);
    const code = screen.getByText(/\[\[not-a-link\]\]/).closest("code");
    expect(code).not.toBeNull();
    expect(document.querySelector(".wiki-link-chip")).toBeNull();
  });

  it("derives heading anchors like the server: H1-H3, [KEY], H3 nesting, dedupe", () => {
    renderWithI18n(
      <WikiMarkdown
        markdown={"# Top\n\n## Alpha\n\n### Beta\n\n## Alpha\n\n## [DOC-1] Shown\n\n#### Ignored"}
      />,
    );
    expect(document.getElementById("s-Top")).not.toBeNull();
    expect(document.getElementById("s-Alpha")).not.toBeNull();
    expect(document.getElementById("s-Alpha / Beta")).not.toBeNull();
    expect(document.getElementById("s-Alpha (2)")).not.toBeNull();
    expect(document.getElementById("s-DOC-1")).not.toBeNull();
    // H4 is below the server's scanHeadings cutoff: no anchor.
    expect(document.querySelector("h4")?.getAttribute("id")).toBeNull();
  });

  it("h4-h6 never consume a heading anchor — ## / #### / ## keeps both H2 ids exact", () => {
    renderWithI18n(<WikiMarkdown markdown={"## Alpha\n\n#### Detail\n\n## Beta"} />);
    expect(document.getElementById("s-Alpha")).not.toBeNull();
    expect(document.getElementById("s-Beta")).not.toBeNull();
    const detail = document.querySelector("h4");
    expect(detail).not.toBeNull();
    expect(detail!.getAttribute("id")).toBeNull(); // no wrong s-… collision
  });

  it("keeps heading ids stable across rerenders with unchanged props", () => {
    const markdown = "## Alpha\n\n### Nested\n\n## Beta";
    const first = renderWithI18n(<WikiMarkdown markdown={markdown} />);
    const idsBefore = Array.from(document.querySelectorAll("h2, h3")).map((el) => el.getAttribute("id"));
    first.rerender(<WikiMarkdown markdown={markdown} />);
    const idsAfter = Array.from(document.querySelectorAll("h2, h3")).map((el) => el.getAttribute("id"));
    expect(idsAfter).toEqual(["s-Alpha", "s-Alpha / Nested", "s-Beta"]);
    expect(idsBefore).toEqual(idsAfter);
  });

  it("skips code entirely in wikilink resolution: same-name chip counted once", () => {
    renderWithI18n(
      <WikiMarkdown
        markdown="See [[架构]] and `[[架构]]`."
        links={[link({ raw: "架构", display: "架构", target: "架构", targetSlug: "architecture" })]}
      />,
    );
    expect(document.querySelectorAll(".wiki-link-chip")).toHaveLength(1);
    const code = screen.getByText("[[架构]]", { selector: "code" });
    expect(code.closest(".wiki-link-chip")).toBeNull();
  });

  it("highlights code fences through StaticCodeBody", () => {
    renderWithI18n(<WikiMarkdown markdown={"```go\nfmt.Println(1)\n```"} />);
    expect(screen.getByTestId("code-shell").querySelector("code")).toHaveTextContent("fmt.Println(1)");
  });

  it("shows the hover preview card with path, snippet and version", async () => {
    const { container } = renderWithI18n(
      <div data-wiki-reader>
        <WikiMarkdown
          markdown="See [[架构]]."
          links={[link({ raw: "架构", display: "架构", target: "架构", targetSlug: "architecture" })]}
          pageMeta={new Map([["architecture", { title: "架构", path: "项目概览 / 架构", version: 3, updatedAt: "2026-11-01", snippet: "架构首段摘要" }]])}
        />
      </div>,
    );
    expect(document.querySelector("[data-wiki-link-preview]")).toBeNull();
    fireEvent.focus(screen.getByRole("button", { name: "架构" }));
    await waitFor(() => expect(document.querySelector("[data-wiki-link-preview]")).toBeInTheDocument());
    const card = document.querySelector("[data-wiki-link-preview]") as HTMLElement;
    expect(card).toHaveTextContent("项目概览 / 架构");
    expect(card).toHaveTextContent("架构首段摘要");
    expect(card).toHaveTextContent("v3");
    expect(card).toHaveClass("w-72", "bg-popover", "text-popover-foreground");
    expect(container.contains(card)).toBe(false);
    expect(document.body.contains(card)).toBe(true);
  });

  it("keeps escaped aliases and embeds clickable in their own GFM cells", () => {
    const onNavigate = vi.fn();
    const { container } = renderWithI18n(
      <WikiMarkdown
        markdown={"| Page | Section |\n| --- | --- |\n| [[page\\|名称]] | [[page#Part\\|_A_ *B* ~~C~~]] |\n| ![[page\\|名称]] | [[page]] |"}
        links={[
          link({ raw: "page|名称", display: "名称" }),
          link({ raw: "page#Part\\|_A_ *B* ~~C~~", section: "Part", sectionAnchor: "part", display: "_A_ *B* ~~C~~" }),
          link({ raw: "page", display: "page" }),
        ]}
        onNavigate={onNavigate}
      />,
    );
    const chips = container.querySelectorAll("td button[data-wiki-link]");
    expect(Array.from(chips, chip => chip.textContent)).toEqual(["名称", "_A_ *B* ~~C~~ › Part", "名称", "page"]);
    expect(chips[2]!.closest("[data-wiki-comment-source]")).toBeTruthy();
    fireEvent.click(chips[1]!);
    expect(onNavigate).toHaveBeenCalledWith({ slug: "billing-ledger", anchor: "part" });
  });

  it("portals a table wikilink preview outside its overflow-hidden container", async () => {
    const { container } = renderWithI18n(
      <div data-testid="clipped-table" style={{ overflow: "hidden" }}>
        <WikiMarkdown
          markdown={"| Page |\n| --- |\n| [[架构]] |"}
          links={[link({ raw: "架构", display: "架构", target: "架构", targetSlug: "architecture" })]}
          pageMeta={new Map([["architecture", { title: "架构", path: "项目概览 / 架构", version: 3, updatedAt: "2026-11-01", snippet: "表格内摘要" }]])}
        />
      </div>,
    );
    const chip = screen.getByRole("button", { name: "架构" });
    fireEvent.mouseEnter(chip);
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    await waitFor(() => expect(document.querySelector("[data-wiki-link-preview]")).toBeInTheDocument());
    const card = document.querySelector("[data-wiki-link-preview]") as HTMLElement;
    expect(card).toHaveTextContent("表格内摘要");
    expect(card.closest("[data-testid='clipped-table']")).toBeNull();
    expect(container.querySelector("[data-wiki-link-preview]")).toBeNull();
    expect(document.body.contains(card)).toBe(true);
  });

  it("resolves [[links]] nested in bold, italics and <mark> — any inline depth", () => {
    renderWithI18n(
      <WikiMarkdown
        markdown={"**[[架构]]**、*[[规则]]*、==[[架构]]== 三处都要成芯片。"}
        links={[
          link({ raw: "架构", display: "架构", target: "架构", targetSlug: "architecture" }),
          link({ raw: "规则", display: "规则", target: "规则", targetSlug: "rules" }),
        ]}
      />,
    );
    expect(document.querySelectorAll(".wiki-link-chip")).toHaveLength(3);
    expect(document.querySelector("strong .wiki-link-chip")).not.toBeNull();
    expect(document.querySelector("em .wiki-link-chip")).not.toBeNull();
    expect(document.querySelector("mark .wiki-link-chip")).not.toBeNull();
  });

  it("keeps [[OL-10]] whole while bare OL-9 autolinks without mentionedIssues and uses WikiIssueChip when mentionedIssues is provided", () => {
    resolveIssueIdentifierMock.mockClear();
    renderWithI18n(
      <WikiMarkdown
        markdown="Fix OL-9 and [[OL-10]] now."
        links={[link({ raw: "OL-10", display: "OL-10", target: "OL-10", targetSlug: "ol-10" })]}
      />,
    );
    // The wiki link resolved through the page's link data, not the autolinker.
    expect(document.querySelector('[data-wiki-link="ol-10"]')).not.toBeNull();
    // Without mentionedIssues (editor preview / history / diff), bare OL-9
    // still flows through the shared mention resolver, while [[OL-10]] does not.
    expect(resolveIssueIdentifierMock).toHaveBeenCalledWith("OL-9");
    expect(resolveIssueIdentifierMock).not.toHaveBeenCalledWith("OL-10");
    expect(document.body.textContent).toContain("OL-9");
    expect(document.body.textContent).not.toContain("[[");

    // With mentionedIssues (main Wiki reader), autolinking is disabled so zero
    // per-identifier lookups fire and matched issues render as WikiIssueChip.
    resolveIssueIdentifierMock.mockClear();
    renderWithI18n(
      <WikiMarkdown
        markdown="Fix OL-9 and [[OL-10]] now."
        links={[link({ raw: "OL-10", display: "OL-10", target: "OL-10", targetSlug: "ol-10" })]}
        mentionedIssues={[{ id: "issue-9", identifier: "OL-9", title: "Fix parser", status: "todo", statusCategory: "todo" }]}
        workspaceSlug="acme"
      />,
    );
    expect(resolveIssueIdentifierMock).not.toHaveBeenCalled();
    expect(document.querySelector("[data-issue-chip-title]")).toHaveTextContent("Fix parser");
  });

  it("renders all 15 callout types and keeps a collapsed body anchored in the DOM", () => {
    const types = ["note", "tip", "important", "warning", "caution", "info", "abstract", "todo", "success", "question", "failure", "danger", "bug", "example", "quote"];
    const source = types.map((type) => `> [!${type}]${type === "warning" ? "-" : ""}\n> ${type} body`).join("\n\n");
    const { container } = renderWithI18n(<WikiMarkdown markdown={source} />);
    expect([...container.querySelectorAll(".wiki-callout")].map((node) => node.getAttribute("data-callout"))).toEqual(types);
    const warning = container.querySelector('[data-callout="warning"]')!;
    expect(warning).toHaveAttribute("data-collapsed", "true");
    expect(screen.getByText("warning body")).not.toHaveAttribute("hidden");
    expect(warning.querySelector(".wiki-callout-content-wrap")).not.toHaveAttribute("aria-hidden");
    fireEvent.click(warning.querySelector(".wiki-callout-fold")!);
    expect(warning).toHaveAttribute("data-collapsed", "false");
  });

  it("indexes custom callout titles but ignores generated default titles", () => {
    const { container } = renderWithI18n(<WikiMarkdown markdown={"> [!NOTE]\n> Body\n\n> [!tip]+ 核心 **结论**\n> Text"} />);
    expect(container.querySelector('[data-callout="note"] .wiki-callout-title > .wiki-callout-title-inner')).toHaveAttribute("data-comment-ignore");
    expect(container.querySelector('[data-callout="tip"] .wiki-callout-title-inner')).not.toHaveAttribute("data-comment-ignore");
    expect(container.querySelector('[data-callout="tip"] strong')).toHaveTextContent("结论");
  });

  it("repairs CJK strong emphasis left literal by CommonMark", () => {
    renderWithI18n(<WikiMarkdown markdown="采用**「家庭」**的架构" />);
    expect(document.querySelector("strong")?.textContent).toBe("「家庭」");
    expect(document.querySelector("[data-wiki-markdown]")?.textContent).not.toContain("**");
  });
});
