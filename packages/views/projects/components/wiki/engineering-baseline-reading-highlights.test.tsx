import { useRef, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WikiThreadSchema, type WikiThread } from "@multica/core/api";
import { splitCommentSections } from "@multica/core/projects/queries";
import { renderWithI18n } from "../../../test/i18n";
import { WikiMarkdown } from "./engineering-baseline-markdown";
import { WikiReadingHighlights } from "./engineering-baseline-reading-highlights";
import * as commentText from "./engineering-baseline-comment-text";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/issue-statuses/hooks", () => ({
  useIssueStatuses: () => ({ colorOf: () => undefined, iconOf: () => undefined }),
}));

const highlights = new Map<string, Set<Range>>();
const rectsDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
beforeEach(() => {
  highlights.clear();
  vi.stubGlobal("CSS", { highlights });
  vi.stubGlobal("Highlight", class extends Set<Range> {
    constructor(...ranges: Range[]) { super(ranges); }
  });
  // jsdom supplies text ranges, but has no layout or CSS Highlight registry.
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true, value: () => [new DOMRect(10, 20, 80, 16)],
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (rectsDescriptor) Object.defineProperty(Range.prototype, "getClientRects", rectsDescriptor);
  else Reflect.deleteProperty(Range.prototype, "getClientRects");
});

const threads = [
  { id: "text", kind: "text", section: "A", exact: "needle" },
  { id: "section", kind: "section", section: "A", exact: "" },
  { id: "changed", kind: "text", section: "A", exact: "removed sentence" },
  { id: "orphaned", kind: "text", section: "Missing", exact: "deleted text" },
  { id: "resolved", kind: "text", section: "A", exact: "needle", resolved: true },
].map(({ id, kind, section, exact, resolved }) => WikiThreadSchema.parse({
  id, page_id: "page", anchor: { kind, section_anchor: section, section_title: section, exact, revision_number: 1 },
  location: { state: "anchored", section_anchor: section },
  resolved_at: resolved ? "2026-11-01T00:00:00Z" : null,
  created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z",
  comments: [{ id: `${id}-comment`, author_type: "member", author_id: "me", body_markdown: "Discuss", created_at: "2026-11-01T00:00:00Z" }],
}));

function Reader({
  markdown,
  onThread,
  items = threads,
  projectId,
  shellWidth,
  headingAccessory,
}: {
  markdown: string;
  onThread: (id: string, siblings: string[]) => void;
  items?: WikiThread[];
  projectId?: string;
  shellWidth?: number;
  headingAccessory?: ReactNode;
}) {
  const readerRef = useRef<HTMLDivElement>(null);
  return (
    <div
      data-wiki-shell
      ref={(el) => {
        if (el && shellWidth !== undefined) {
          Object.defineProperty(el, "clientWidth", { configurable: true, value: shellWidth });
        }
      }}
    >
      <div ref={readerRef}>
        <article>
          {splitCommentSections(markdown).map((section) => <section key={section.anchor} data-wiki-comment-section={section.anchor} data-section-title={section.title}>
            <WikiMarkdown markdown={section.markdown} currentSectionAnchor={section.level > 0 ? section.anchor : undefined} headingAccessory={headingAccessory} />
          </section>)}
        </article>
        <WikiReadingHighlights readerRef={readerRef} threads={items} contentKey={markdown} revisionNumber={2} activeThreadId="text" projectId={projectId} onThread={onThread} onCompose={vi.fn()} />
      </div>
    </div>
  );
}

function highlightedText(suffix = "") {
  const entry = [...highlights].find(([key]) => suffix ? key.endsWith(suffix) : !key.endsWith("-active") && !key.endsWith("-pending"));
  expect(entry).toBeDefined();
  return [...entry![1]].map((range) => range.toString());
}

it("removes changed text markers after an edit while keeping explicit section markers", () => {
  const onThread = vi.fn();
  const { rerender } = renderWithI18n(<Reader markdown={"## A\nfirst needle"} onThread={onThread} />, { locale: "en" });
  expect(highlightedText()).toEqual(["needle", "A"]);
  expect(highlightedText("-active")).toEqual(["needle"]);
  fireEvent.click(screen.getByRole("button", { name: "Comments (2)" }));
  expect(onThread).toHaveBeenLastCalledWith("text", ["text", "section"]);

  rerender(<Reader markdown={"## A\nrewritten sentence"} onThread={onThread} />);
  expect(highlightedText()).toEqual(["A"]);
  expect(highlightedText("-active")).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Comments (1)" }));
  expect(onThread).toHaveBeenLastCalledWith("section", ["section"]);

  rerender(<Reader markdown={"## B\nrewritten sentence"} onThread={onThread} />);
  expect(highlightedText()).toEqual([]);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("keeps section issue accessories out of text offsets and heading highlights", () => {
  const sectionThread = threads.find((thread) => thread.id === "section")!;
  const { container } = renderWithI18n(
    <Reader
      markdown={"## A\nfirst needle"}
      items={[sectionThread]}
      headingAccessory={<button type="button" data-comment-ignore aria-label="Linked issues: 2">2</button>}
      onThread={vi.fn()}
    />,
    { locale: "en" },
  );
  expect(highlightedText()).toEqual(["A"]);
  const body = container.querySelector<HTMLElement>("[data-wiki-markdown]")!;
  expect(commentText.indexWikiCommentText(body).text).toBe("A first needle");
});

it("still highlights a text anchor moved into a different section", () => {
  const onThread = vi.fn();
  renderWithI18n(<Reader markdown={"## B\nfirst needle"} onThread={onThread} />, { locale: "en" });
  expect(highlightedText()).toEqual(["needle"]);
  expect(highlightedText("-active")).toEqual(["needle"]);
  fireEvent.click(screen.getByRole("button", { name: "Comments (1)" }));
  expect(onThread).toHaveBeenLastCalledWith("text", ["text"]);
});

it("renders a minimal margin issue chip that opens the thread without Compass, Unlink, or empty 0 count", () => {
  const onThread = vi.fn();
  const linkedOnly = WikiThreadSchema.parse({
    id: "linked-only", page_id: "page", issue_id: "issue-1", identifier: "OL-1569",
    anchor: { kind: "text", section_anchor: "A", section_title: "A", exact: "needle", revision_number: 1 },
    location: { state: "anchored", section_anchor: "A" },
    resolved_at: null, created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z",
    comments: [],
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = renderWithI18n(
    <QueryClientProvider client={qc}>
      <Reader markdown={"## A\nfirst needle"} items={[linkedOnly]} projectId="project-1" shellWidth={1024} onThread={onThread} />
    </QueryClientProvider>,
    { locale: "en" },
  );
  expect(container.querySelector('[data-wiki-margin-mark="wide"]')).not.toBeNull();
  expect(screen.queryByRole("link", { name: "Locate in Star Map" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Unlink issue" })).not.toBeInTheDocument();
  expect(container.querySelector("[data-wiki-comment-count]")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "OL-1569" }));
  expect(onThread).toHaveBeenCalledWith("linked-only", ["linked-only"]);
});

it("opens the displayed bound thread from a mixed compact badge and keeps sibling switching", () => {
  const onThread = vi.fn();
  const commentFirst = WikiThreadSchema.parse({
    id: "text", page_id: "page",
    anchor: { kind: "text", section_anchor: "A", section_title: "A", exact: "needle", revision_number: 1 },
    location: { state: "anchored", section_anchor: "A" },
    resolved_at: null, created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z",
    comments: [{ id: "c1", author_type: "member", author_id: "me", body_markdown: "Discuss", created_at: "2026-11-01T00:00:00Z" }],
  });
  const boundSecond = WikiThreadSchema.parse({
    id: "bound", page_id: "page", issue_id: "issue-1", identifier: "OL-1569",
    anchor: { kind: "text", section_anchor: "A", section_title: "A", exact: "needle", revision_number: 1 },
    location: { state: "anchored", section_anchor: "A" },
    resolved_at: null, created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z",
    comments: [],
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = renderWithI18n(
    <QueryClientProvider client={qc}>
      <Reader markdown={"## A\nfirst needle"} items={[commentFirst, boundSecond]} projectId="project-1" shellWidth={600} onThread={onThread} />
    </QueryClientProvider>,
    { locale: "en" },
  );
  const badge = container.querySelector('[data-wiki-margin-mark="compact"] button[data-wiki-margin-issue="OL-1569"]')!;
  expect(badge).not.toBeNull();
  fireEvent.click(badge);
  expect(onThread).toHaveBeenCalledWith("bound", ["text", "bound"]);
});

it("spaces adjacent wide margin groups below wrapped multi-issue chips", () => {
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value(this: Range) {
      return [new DOMRect(10, this.toString().includes("second") ? 44 : 20, 80, 16)];
    },
  });
  const makeBound = (id: string, identifier: string, exact: string) => WikiThreadSchema.parse({
    id, page_id: "page", issue_id: `issue-${id}`, identifier,
    anchor: { kind: "text", section_anchor: "A", section_title: "A", exact, revision_number: 1 },
    location: { state: "anchored", section_anchor: "A" },
    resolved_at: null, created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z",
    comments: [],
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = renderWithI18n(
    <QueryClientProvider client={qc}>
      <Reader
        markdown={"## A\nfirst line\n\nsecond line"}
        items={[
          makeBound("first-a", "OL-1569", "first"),
          makeBound("first-b", "OL-1570", "first"),
          makeBound("second-a", "OL-1572", "second"),
        ]}
        projectId="project-1"
        shellWidth={1024}
        onThread={vi.fn()}
      />
    </QueryClientProvider>,
    { locale: "en" },
  );
  const marks = [...container.querySelectorAll<HTMLElement>('[data-wiki-margin-mark="wide"]')];
  expect(marks).toHaveLength(2);
  expect(parseFloat(marks[0]!.style.top)).toBe(20);
  // Two wrapped chips occupy 52px + 4px gap, so the adjacent line group must clear 76px.
  expect(parseFloat(marks[1]!.style.top)).toBeGreaterThanOrEqual(76);
});

it("short-circuits DOM text indexing on empty-comment pages while keeping drag-selection comment creation active", () => {
  const indexSpy = vi.spyOn(commentText, "indexWikiCommentText");
  const onCompose = vi.fn();
  const rectDesc = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true, value: () => new DOMRect(10, 40, 80, 16),
  });
  try {
    function EmptyReader() {
      const readerRef = useRef<HTMLDivElement>(null);
      return (
        <div ref={readerRef}>
          <article>
            <section data-wiki-comment-section="A" data-section-title="A">
              <WikiMarkdown markdown={"## A\nfirst needle"} />
            </section>
          </article>
          <WikiReadingHighlights
            readerRef={readerRef}
            threads={[]}
            contentKey="rev-1"
            revisionNumber={1}
            onThread={vi.fn()}
            onCompose={onCompose}
          />
        </div>
      );
    }
    const { container } = renderWithI18n(<EmptyReader />, { locale: "en" });
    expect(indexSpy).not.toHaveBeenCalled();

    // Drag-selecting text still invokes wikiSelectionAnchor and opens "Add comment".
    const p = container.querySelector("p")!;
    const range = document.createRange();
    range.setStart(p.firstChild!, 0);
    range.setEnd(p.firstChild!, 12);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.mouseUp(p);

    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
    expect(onCompose).toHaveBeenCalledWith(expect.objectContaining({
      kind: "text", sectionAnchor: "A", exact: "first needle",
    }));
    selection.removeAllRanges();
  } finally {
    indexSpy.mockRestore();
    if (rectDesc) Object.defineProperty(Range.prototype, "getBoundingClientRect", rectDesc);
    else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  }
});
