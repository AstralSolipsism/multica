import type { WikiCommentAnchor } from "@multica/core/api";

const blocks = new Set(["P", "BR", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "PRE", "TR", "TD", "TH", "BLOCKQUOTE", "DIV", "UL", "OL", "TABLE", "HR"]);
const noise = '[data-wiki-link-preview], [data-comment-ignore], .code-block-wrapper > div:first-child, button:not([data-wiki-link]), input, textarea, select, svg, [aria-hidden="true"], [hidden], [data-rich-table-chrome], [data-issue-chip-title], .image-error-label';
interface Point { node: Node; offset: number }
export interface CommentTextIndex {
  text: string;
  starts: Point[];
  ends: Point[];
  range: (start: number, length: number) => Range | null;
}

/** Normalized text retains a DOM point for every UTF-16 unit, without DOM edits. */
export function indexWikiCommentText(root: HTMLElement): CommentTextIndex {
  let text = "", pendingSpace: { start?: Point; end?: Point } | null = null;
  const starts: Point[] = [], ends: Point[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.textContent ?? "";
      for (let i = 0; i < value.length; i++) {
        const start = { node: node as Text, offset: i }, end = { node: node as Text, offset: i + 1 };
        if (/\s/.test(value[i]!)) { pendingSpace = { start: pendingSpace?.start ?? start, end }; continue; }
        if (pendingSpace && text) {
          text += " "; starts.push(pendingSpace.start ?? ends.at(-1)!); ends.push(pendingSpace.end ?? start);
        }
        pendingSpace = null; text += value[i]; starts.push(start); ends.push(end);
      }
      return;
    }
    if (!(node instanceof Element) || node.matches(noise)) return;
    // Rendered diagrams/HTML retain the GFM code source as one atomic block.
    // Their preview chrome, SVG labels and iframe contents are not text anchors.
    const math = node.getAttribute("data-math-source");
    const source = math ?? node.getAttribute("data-wiki-comment-source");
    if (source !== null && node.parentNode) {
      const offset = Array.from(node.parentNode.childNodes).indexOf(node);
      const start = { node: node.parentNode, offset }, end = { node: node.parentNode, offset: offset + 1 };
      const normalized = source.replace(/\s+/g, " ").trim();
      if (normalized) {
        if (text && (math === null || pendingSpace || blocks.has(node.tagName))) { text += " "; starts.push(ends.at(-1)!); ends.push(start); }
        for (let i = 0; i < normalized.length; i++) { text += normalized[i]; starts.push(start); ends.push(end); }
      }
      pendingSpace = math === null || blocks.has(node.tagName) ? {} : null;
      return;
    }
    const block = blocks.has(node.tagName);
    if (block) pendingSpace ??= {};
    for (const child of node.childNodes) walk(child);
    if (block) pendingSpace ??= {};
  };
  walk(root);
  return { text, starts, ends, range(start, length) {
    const first = starts[start], last = ends[start + length - 1];
    if (!first || !last) return null;
    const range = root.ownerDocument.createRange(); range.setStart(first.node, first.offset); range.setEnd(last.node, last.offset); return range;
  } };
}

export function wikiSelectionAnchor(root: HTMLElement, selection: Selection | null, revisionNumber: number): { anchor: WikiCommentAnchor; range: Range } | null {
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const selected = selection.getRangeAt(0);
  const element = selected.startContainer.nodeType === Node.ELEMENT_NODE ? selected.startContainer as Element : selected.startContainer.parentElement;
  const section = element?.closest<HTMLElement>("[data-wiki-comment-section]");
  if (!section || !root.contains(section)) return null;
  const ignored = `${noise}, [data-wiki-comment-source]`;
  for (let node = element?.closest(ignored); node; node = node.parentElement?.closest(ignored)) {
    // KaTeX hides its visual glyphs from screen readers, not from selection.
    // Only that subtree is exempt; outer hidden regions and UI stay excluded.
    if (!node.matches('.katex-html[aria-hidden="true"]') || !node.closest("[data-math-source]")) return null;
  }
  const textRoot = section.querySelector<HTMLElement>("[data-wiki-markdown]");
  if (!textRoot) return null;
  const index = indexWikiCommentText(textRoot);
  // Intersect half-open ranges, including repeated points for atomic blocks.
  const first = (points: Point[], atStart: boolean) => {
    const boundary = selected.cloneRange();
    boundary.collapse(atStart);
    let low = 0, high = points.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const point = points[mid]!;
      const order = boundary.comparePoint(point.node, point.offset);
      if (atStart ? order > 0 : order >= 0) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const start = first(index.ends, true);
  const end = first(index.starts, false);
  const exact = index.text.slice(start, end).trimEnd();
  if ([...exact].length < 2 || [...exact].length > 500) return null;
  const range = index.range(start, exact.length); if (!range) return null;
  return { range, anchor: { kind: "text", sectionAnchor: section.dataset.wikiCommentSection!, sectionTitle: section.dataset.sectionTitle ?? "", exact, prefix: [...index.text.slice(0, start)].slice(-64).join(""), suffix: [...index.text.slice(start + exact.length)].slice(0, 64).join(""), start, revisionNumber } };
}
