// Rendering-state rich diff for the baseline wiki (OL-1329, contract §7.4).
//
// Zero new dependencies: the generic Myers sequence diff moved here from the
// retired baseline-source-diff.ts, top-level blocks come from
// mdast-util-from-markdown (already a core dependency), and word tokens use
// Intl.Segmenter. The module guarantees the headline property the fixtures
// pin: whenever the two markdown sources differ, the diff contains at least
// one non-same entry; when only structure fields differ, callers render the
// metadata bar instead.
//
// Review-driven rules:
// - Block equality is EXACT source equality (plus signature): whitespace-only
//   edits (indent, hard breaks) always surface as del/add or mod, never empty.
// - An adjacent del+add of the same kind pairs into a "mod" only when the
//   token-level LCS hit rate is ≥ 0.5 (tables: ≥ 0.34); unrelated text of the
//   same kind stays a separate delete + add.
// - GFM without a GFM plugin: fromMarkdown parses tables as paragraphs and
//   task-list markers as plain item text, so splitWikiBlocks detects GFM
//   delimiter rows (align attrs) and task markers (checked attr) from the raw
//   source. mdast stays authoritative for every other kind/position.
// - Word tokens preserve whitespace so unchanged runs reconstruct readable
//   text ("The quick ", not "Thequick"). Zero-width format characters
//   (U+200B–200F, U+2060–2064, U+FEFF) are invisible in rendering and are
//   ignored by tokens; differences confined to them fall through to the
//   whole-block compare fallback.

import type { Content, Heading, List, Code, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { splitCommentSections } from "./baseline-comment-anchors";

// ---------- generic sequence diff (Myers LCS) ----------

export type SequenceOp = { op: "same" | "del" | "add"; aIndex?: number; bIndex?: number };

/** Longest-common-subsequence alignment over any sequence. */
export function diffSequence<T>(a: T[], b: T[], equals: (x: T, y: T) => boolean): SequenceOp[] {
  const n = a.length;
  const m = b.length;
  // Bounded Myers frontier: a fixed edit budget caps trace storage and work.
  // On highly divergent inputs, preserve common ends and show the middle as
  // a replacement rather than exhausting memory on an optimal alignment.
  const budget = 128;
  let prefix = 0;
  while (prefix < n && prefix < m && equals(a[prefix]!, b[prefix]!)) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix &&
    equals(a[n - suffix - 1]!, b[m - suffix - 1]!)) suffix++;
  const out: SequenceOp[] = Array.from({ length: prefix }, (_, i) => ({ op: "same", aIndex: i, bIndex: i }));
  const an = n - prefix - suffix;
  const bn = m - prefix - suffix;
  const trace: Int32Array[] = [];
  const offset = budget + 1;
  let frontier = new Int32Array(2 * offset + 1).fill(-1);
  frontier[offset + 1] = 0;
  let distance = -1;
  outer: for (let d = 0; d <= budget; d++) {
    const next = frontier.slice();
    for (let k = -d; k <= d; k += 2) {
      const i = offset + k;
      let x = k === -d || (k !== d && frontier[i - 1]! < frontier[i + 1]!)
        ? frontier[i + 1]! : frontier[i - 1]! + 1;
      let y = x - k;
      while (x < an && y < bn && equals(a[prefix + x]!, b[prefix + y]!)) { x++; y++; }
      next[i] = x;
      if (x >= an && y >= bn) {
        distance = d;
        break outer;
      }
    }
    trace.push(next);
    frontier = next;
  }
  if (distance < 0) {
    for (let i = 0; i < an; i++) out.push({ op: "del", aIndex: prefix + i });
    for (let j = 0; j < bn; j++) out.push({ op: "add", bIndex: prefix + j });
  } else {
    const middle: SequenceOp[] = [];
    let x = an;
    let y = bn;
    for (let d = distance; d > 0; d--) {
      const prev = trace[d - 1]!;
      const k = x - y;
      const i = offset + k;
      const insert = k === -d || (k !== d && prev[i - 1]! < prev[i + 1]!);
      const prevK = insert ? k + 1 : k - 1;
      const prevX = prev[offset + prevK]!;
      const prevY = prevX - prevK;
      while (x > prevX && y > prevY) middle.push({ op: "same", aIndex: prefix + --x, bIndex: prefix + --y });
      if (insert) middle.push({ op: "add", bIndex: prefix + --y });
      else middle.push({ op: "del", aIndex: prefix + --x });
    }
    while (x > 0 && y > 0) middle.push({ op: "same", aIndex: prefix + --x, bIndex: prefix + --y });
    middle.reverse();
    // Keep deletion before insertion within an unmatched run, as block pairing expects.
    let i = 0;
    while (i < middle.length) {
      if (middle[i]!.op === "same") { out.push(middle[i++]!); continue; }
      let j = i;
      while (j < middle.length && middle[j]!.op !== "same") j++;
      for (const op of middle.slice(i, j)) if (op.op === "del") out.push(op);
      for (const op of middle.slice(i, j)) if (op.op === "add") out.push(op);
      i = j;
    }
  }
  for (let i = suffix; i > 0; i--) out.push({ op: "same", aIndex: n - i, bIndex: m - i });
  return out;
}

// ---------- top-level blocks ----------

export type WikiBlockKind = "heading" | "paragraph" | "list" | "code" | "table" | "blockquote" | "thematicBreak" | "html" | "other";

export interface WikiBlock {
  kind: WikiBlockKind;
  source: string;
  /** Block attribute signature: type + heading depth + list start/ordered + checked + code lang + table align. */
  signature: string;
  attrs: Record<string, string>;
  position: { start: number; end: number };
}

function kindOf(node: Content): WikiBlockKind {
  switch (node.type) {
    case "heading": return "heading";
    case "list": return "list";
    case "code": return "code";
    case "table": return "table";
    case "blockquote": return "blockquote";
    case "thematicBreak": return "thematicBreak";
    case "html": return "html";
    case "paragraph": return "paragraph";
    default: return "other";
  }
}

function blockSignature(kind: WikiBlockKind, node: Content): { signature: string; attrs: Record<string, string> } {
  const attrs: Record<string, string> = {};
  switch (kind) {
    case "heading":
      attrs.depth = String((node as Heading).depth ?? 0);
      break;
    case "list": {
      const list = node as List;
      attrs.ordered = String(list.ordered ?? false);
      if (list.start != null && list.start !== 1) attrs.start = String(list.start);
      const first = list.children[0];
      if (first && first.type === "listItem" && first.checked != null) attrs.checked = String(first.checked);
      break;
    }
    case "code":
      attrs.lang = String((node as Code).lang ?? "");
      break;
    case "table": {
      const table = node as Table;
      attrs.align = (table.align ?? []).map((a) => String(a ?? "none")).join(",");
      break;
    }
    default:
      break;
  }
  const signature = [kind, ...Object.entries(attrs).map(([k, v]) => `${k}=${v}`)].join("|");
  return { signature, attrs };
}

/** GFM table delimiter cell: `---`, `:---`, `:---:`, `---:`. */
const delimiterCell = /^:?-{1,}:?$/;

/**
 * GFM tables parse as paragraphs without the GFM extension, so detect a
 * delimiter row (needs a leading header row, hence lines from index 1) and
 * derive the alignment attribute string from its cells.
 */
function tableAlignFromSource(source: string): string | undefined {
  const lines = source.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.includes("|")) continue;
    const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
    if (cells.length === 0 || !cells.every((cell) => delimiterCell.test(cell))) continue;
    return cells
      .map((cell) => {
        if (cell.startsWith(":") && cell.endsWith(":")) return "center";
        if (cell.endsWith(":")) return "right";
        if (cell.startsWith(":")) return "left";
        return "none";
      })
      .join(",");
  }
  return undefined;
}

/** Task-list marker in raw source: `- [ ]` / `* [x]` / `1. [X]` (GFM extension absent, so mdast misses it). */
const taskMarker = /(?:^|\n)[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[( |x|X)\][ \t]/;

/** Split markdown into top-level blocks with source ranges from mdast positions. */
export function splitWikiBlocks(markdown: string): WikiBlock[] {
  if (markdown.length > 200_000) {
    const sections = splitCommentSections(markdown);
    let offset = markdown.length - sections.reduce((sum, section) => sum + section.markdown.length, 0);
    return sections.flatMap(({ markdown: section }) => {
      const start = offset;
      offset += section.length;
      const blocks = section.length > 200_000 ? [wholeBodyBlock(section)] : splitWikiBlocks(section);
      return blocks.map((block) => ({ ...block, position: { start: start + block.position.start, end: start + block.position.end } }));
    });
  }
  const tree = fromMarkdown(markdown);
  const blocks: WikiBlock[] = [];
  for (const node of tree.children) {
    const start = node.position?.start?.offset ?? 0;
    const end = node.position?.end?.offset ?? markdown.length;
    const source = markdown.slice(start, end);
    let kind = kindOf(node);
    const { attrs } = blockSignature(kind, node);
    if (kind === "paragraph") {
      const align = tableAlignFromSource(source);
      if (align !== undefined) {
        kind = "table";
        attrs.align = align;
      }
    } else if (kind === "list" && attrs.checked === undefined) {
      const marker = source.match(taskMarker);
      if (marker && marker[1] !== undefined) attrs.checked = marker[1] === " " ? "false" : "true";
    }
    const signature = [kind, ...Object.entries(attrs).map(([k, v]) => `${k}=${v}`)].join("|");
    blocks.push({ kind, source, signature, attrs, position: { start, end } });
  }
  return blocks;
}

// ---------- word tokens with inline signatures ----------

export interface WikiWordToken {
  text: string;
  /** Inline formatting + link target signature; equal text with a different signature is a change. */
  signature: string;
}

const inlinePattern = new RegExp(
  [
    "(?<img>!\\[[^\\]]*\\]\\([^)]*\\))",
    "(?<wiki>\\[\\[[^\\]\\n\\r]+\\]\\])",
    "(?<link>\\[[^\\]]+\\]\\([^)]*\\))",
    "(?<code>`[^`\\n]+`)",
    "(?<boldStrong>\\*\\*[^*\\n]+\\*\\*)",
    "(?<bold>__[^_\\n]+__)",
    "(?<em>\\*[^*\\n]+\\*)",
    "(?<em2>_[^_\\n]+_)",
    "(?<del>~~[^~\\n]+~~)",
  ].join("|"),
  "g",
);

function signatureFor(groupName: string, match: string): string {
  switch (groupName) {
    case "img": return `img:${match}`;
    case "wiki": return `wiki:${match}`;
    case "link": {
      const href = match.slice(match.lastIndexOf("](") + 2, -1);
      return `a:${href.toLowerCase()}`;
    }
    case "code": return "code";
    case "boldStrong":
    case "bold": return "strong";
    case "em":
    case "em2": return "em";
    case "del": return "del";
    default: return "";
  }
}

let segmenter: Intl.Segmenter | undefined;
function wordSegmenter(): Intl.Segmenter {
  if (!segmenter) segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
  return segmenter;
}

/** Segment one block's source into tokens: inline markup stays atomic, plain text goes through Intl.Segmenter. */
export function tokenizeWikiBlock(source: string): WikiWordToken[] {
  const tokens: WikiWordToken[] = [];
  let cursor = 0;
  for (const match of source.matchAll(inlinePattern)) {
    const groups = match.groups ?? {};
    const index = match.index ?? 0;
    if (index > cursor) tokens.push(...segmentWikiText(source.slice(cursor, index)));
    const groupName = Object.keys(groups).find((key) => groups[key] !== undefined) ?? "";
    const text = match[0];
    tokens.push({ text, signature: signatureFor(groupName, text) });
    cursor = index + text.length;
  }
  if (cursor < source.length) tokens.push(...segmentWikiText(source.slice(cursor)));
  return tokens;
}

/**
 * Word segments of plain text, whitespace preserved and zero-width format
 * characters dropped. Exported so the rendered-DOM diff in views reuses the
 * exact same tokenizer semantics instead of growing a second one.
 */
export function segmentWikiText(text: string): WikiWordToken[] {
  const out: WikiWordToken[] = [];
  for (const part of wordSegmenter().segment(text)) {
    // Keep EVERY segment — whitespace included — so unchanged runs render
    // readable text. Zero-width format characters are invisible in the
    // rendered output, so they do not distinguish tokens.
    const segment = part.segment.replace(/[\u200B-\u200F\u2060-\u2064\uFEFF]/g, "");
    if (segment !== "") out.push({ text: segment, signature: "" });
  }
  return out;
}


// ---------- block diff ----------

export type WikiBlockDiffEntry =
  | { op: "same"; block: WikiBlock }
  | { op: "del"; block: WikiBlock }
  | { op: "add"; block: WikiBlock }
  | { op: "mod"; before: WikiBlock; after: WikiBlock; attrChanges: string[] };

function blockEquals(a: WikiBlock, b: WikiBlock): boolean {
  return a.signature === b.signature && a.source === b.source;
}

/**
 * Token-level LCS hit rate between two blocks: shared tokens over the larger
 * token count. Guards the mod pairing below so an adjacent del+add only
 * becomes a "mod" when the blocks are genuinely mostly the same text.
 */
function tokenHitRate(a: WikiBlock, b: WikiBlock): number {
  if (a.source.length > 200_000 || b.source.length > 200_000) return 1;
  const before = tokenizeWikiBlock(a.source);
  const after = tokenizeWikiBlock(b.source);
  const total = Math.max(before.length, after.length);
  if (total > 4000) return 1;
  if (total === 0) return 1;
  const sameCount = diffSequence(before, after, (x, y) => x.text === y.text && x.signature === y.signature)
    .filter((op) => op.op === "same").length;
  return sameCount / total;
}

/** Opaque rendered block used when inter-block source bytes are the only change. */
function wholeBodyBlock(source: string): WikiBlock {
  return { kind: "other", source, signature: "whole-body", attrs: {}, position: { start: 0, end: source.length } };
}

export function diffWikiMarkdown(before: string, after: string): WikiBlockDiffEntry[] {
  if (before === after) return [];
  const beforeBlocks = splitWikiBlocks(before);
  const afterBlocks = splitWikiBlocks(after);
  const entries = diffWikiBlockLists(beforeBlocks, afterBlocks);
  // Block splitting drops bytes BETWEEN blocks (blank-line counts and trailing
  // whitespace). If all aligned blocks compare equal, differing sources still
  // require a visible whole-body comparison (§7.4 item 6).
  if (entries.some((entry) => entry.op !== "same")) return entries;
  return [{
    op: "mod",
    before: wholeBodyBlock(before),
    after: wholeBodyBlock(after),
    attrChanges: [],
  }];
}

/**
 * Align two markdown bodies. Structure-only revisions (rename/move/archive)
 * produce no entries here — the caller shows the metadata bar instead. The
 * pairing rule keeps an adjacent del+add pair of the same kind as a
 * modification only when the token-level LCS hit rate reaches the threshold
 * (0.5, or 0.34 for tables); below that the blocks stay a separate delete +
 * add, mirroring the rendered-diff contract.
 */
function diffWikiBlockLists(beforeBlocks: WikiBlock[], afterBlocks: WikiBlock[]): WikiBlockDiffEntry[] {
  const ops = diffSequence(beforeBlocks, afterBlocks, blockEquals);
  const out: WikiBlockDiffEntry[] = [];
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    if (!op) continue;
    if (op.op === "same") {
      const block = beforeBlocks[op.aIndex as number];
      if (block) out.push({ op: "same", block });
      continue;
    }
    if (op.op === "del") {
      const next = ops[k + 1];
      const a = beforeBlocks[op.aIndex as number];
      const b = next?.op === "add" ? afterBlocks[next.bIndex as number] : undefined;
      if (a && b && (a.kind === b.kind || (a.kind === "heading" && b.kind === "heading"))) {
        const threshold = a.kind === "table" ? 0.34 : 0.5;
        if (tokenHitRate(a, b) >= threshold) {
          out.push({ op: "mod", before: a, after: b, attrChanges: attrChangeLabels(a, b) });
          k++;
          continue;
        }
      }
      if (a) out.push({ op: "del", block: a });
      continue;
    }
    const block = afterBlocks[op.bIndex as number];
    if (block) out.push({ op: "add", block });
  }
  return out;
}

function attrChangeLabels(a: WikiBlock, b: WikiBlock): string[] {
  const labels: string[] = [];
  if (a.kind === "heading" && a.attrs.depth !== b.attrs.depth) {
    labels.push(`H${a.attrs.depth} → H${b.attrs.depth}`);
  }
  if (a.attrs.ordered !== undefined && a.attrs.ordered !== b.attrs.ordered) {
    labels.push(`${a.attrs.ordered === "true" ? "ordered" : "unordered"} → ${b.attrs.ordered === "true" ? "ordered" : "unordered"}`);
  }
  if (a.attrs.checked !== undefined && a.attrs.checked !== b.attrs.checked) {
    labels.push(`${a.attrs.checked === "true" ? "☑" : "☐"} → ${b.attrs.checked === "true" ? "☑" : "☐"}`);
  }
  if (a.attrs.lang !== undefined && a.attrs.lang !== b.attrs.lang) {
    labels.push(`语言 ${a.attrs.lang || "—"} → ${b.attrs.lang || "—"}`);
  }
  if (a.attrs.align !== undefined && a.attrs.align !== b.attrs.align) {
    labels.push(`对齐 ${a.attrs.align} → ${b.attrs.align}`);
  }
  return labels;
}

// ---------- structure metadata bar ----------

export interface WikiStructureSnapshot {
  title: string;
  slug: string;
  parent: string | null;
  position: number;
  archived: boolean;
}

export type WikiStructureChange = { field: keyof WikiStructureSnapshot; from: unknown; to: unknown };

export function diffWikiStructure(before: WikiStructureSnapshot, after: WikiStructureSnapshot): WikiStructureChange[] {
  const out: WikiStructureChange[] = [];
  for (const field of ["title", "slug", "parent", "position", "archived"] as const) {
    if (before[field] !== after[field]) {
      out.push({ field, from: before[field], to: after[field] });
    }
  }
  return out;
}

// ---------- source-line mode (collapsed fallback view) ----------

export type WikiSourceLineOp = { op: "same" | "del" | "add"; text: string };

export function diffWikiSourceLines(before: string, after: string): WikiSourceLineOp[] {
  const a = before.length ? before.split(/\r?\n/) : [];
  const b = after.length ? after.split(/\r?\n/) : [];
  return diffSequence(a, b, (x, y) => x === y).flatMap((op) => {
    const text = op.op === "add" ? b[op.bIndex as number] : a[op.aIndex as number];
    return text !== undefined ? [{ op: op.op, text }] : [];
  });
}

/** The "never empty" property the fixtures assert: different sources must produce a visible marker. */
export function wikiDiffHasChanges(before: string, after: string, structure: WikiStructureChange[]): boolean {
  const diff = diffWikiMarkdown(before, after);
  const hasBodyChange = diff.some((entry) => entry.op !== "same");
  if (before !== after && !hasBodyChange) {
    // Any raw-source difference is a change, even when block alignment sees
    // none (whitespace-only edits collapsed by the matcher would otherwise
    // hide a real revision).
    return true;
  }
  return hasBodyChange || structure.length > 0;
}
