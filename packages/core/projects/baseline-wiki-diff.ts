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
import { parseWikiFrontmatter } from "./wiki-frontmatter";

// ---------- generic sequence diff (Myers LCS) ----------

export type SequenceOp = { op: "same" | "del" | "add"; aIndex?: number; bIndex?: number };

// Myers' bidirectional search intersects two shortest-edit frontiers rather
// than storing the frontier at every distance. Coordinates are relative to
// the current subrange; both scratch arrays are reused across splits.
function middleSplit<T>(
  a: T[], b: T[], equals: (x: T, y: T) => boolean,
  aStart: number, bStart: number, n: number, m: number,
  forward: Int32Array, reverse: Int32Array, work: { remaining: number },
): [number, number] | undefined {
  const maxD = Math.ceil((n + m) / 2);
  const offset = maxD + 1;
  const delta = n - m;
  const odd = delta % 2 !== 0;
  forward.fill(-1, 0, 2 * offset + 1);
  reverse.fill(-1, 0, 2 * offset + 1);
  forward[offset + 1] = reverse[offset + 1] = 0;

  for (let d = 0; d <= maxD; d++) {
    for (const backwards of [false, true]) {
      const frontier = backwards ? reverse : forward;
      const other = backwards ? forward : reverse;
      // Paths outside the edit rectangle cannot contribute to the result.
      for (let k = -d; k <= d; k += 2) {
        if (--work.remaining < 0) return;
        const i = offset + k;
        const left = k > -d ? frontier[i - 1]! : -1;
        const down = k < d || d === 0 ? frontier[i + 1]! : -1;
        const deletion = left >= 0 && left < n ? left + 1 : -1;
        const insertion = down >= 0 && down - k <= m ? down : -1;
        let x = Math.max(deletion, insertion);
        let y = x - k;
        if (x < 0) {
          frontier[i] = -1;
          continue;
        }
        while (x < n && y < m) {
          if (--work.remaining < 0) return;
          const ai = aStart + (backwards ? n - x - 1 : x);
          const bi = bStart + (backwards ? m - y - 1 : y);
          if (!equals(a[ai]!, b[bi]!)) break;
          x++;
          y++;
        }
        frontier[i] = x;

        // Odd delta overlaps the previous reverse layer; even delta the
        // current forward layer. Their diagonal coordinates sum to delta.
        if (backwards === odd) continue;
        const otherK = delta - k;
        const otherD = backwards ? d : d - 1;
        if (Math.abs(otherK) > otherD) continue;
        const otherX = other[offset + otherK]!;
        if (otherX >= 0 && x + otherX >= n) {
          return backwards ? [otherX, otherX - otherK] : [x, y];
        }
      }
    }
  }
  return undefined;
}

/** Myers LCS alignment: O((N+M)D) work and O(N+M) space (including output). */
export function diffSequence<T>(a: T[], b: T[], equals: (x: T, y: T) => boolean): SequenceOp[] {
  const matches = new Int32Array(a.length).fill(-1);
  const size = 2 * (Math.ceil((a.length + b.length) / 2) + 1) + 1;
  const forward = new Int32Array(size);
  const reverse = new Int32Array(size);
  // Bound actual search work, not edit distance. Only an extremely divergent
  // unresolved subrange falls back to replacement, retaining known matches.
  const work = { remaining: 16_000_000 };
  const pending: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  while (pending.length) {
    let [as, ae, bs, be] = pending.pop()!;
    while (as < ae && bs < be && equals(a[as]!, b[bs]!)) matches[as++] = bs++;
    while (as < ae && bs < be && equals(a[ae - 1]!, b[be - 1]!)) matches[--ae] = --be;
    if (as === ae || bs === be || work.remaining < 0) continue;

    const split = middleSplit(a, b, equals, as, bs, ae - as, be - bs, forward, reverse, work);
    if (!split) continue;
    const x = as + split[0], y = bs + split[1];
    // With equal ends removed, a terminal overlap has no interior match.
    if ((x === as && y === bs) || (x === ae && y === be)) continue;
    pending.push([x, ae, y, be], [as, x, bs, y]);
  }

  // Emit each unmatched run as deletions then insertions for block pairing.
  const out: SequenceOp[] = [];
  let i = 0, j = 0;
  for (let x = 0; x < matches.length; x++) {
    const y = matches[x]!;
    if (y < 0) continue;
    while (i < x) out.push({ op: "del", aIndex: i++ });
    while (j < y) out.push({ op: "add", bIndex: j++ });
    out.push({ op: "same", aIndex: i++, bIndex: j++ });
  }
  while (i < a.length) out.push({ op: "del", aIndex: i++ });
  while (j < b.length) out.push({ op: "add", bIndex: j++ });
  return out;
}

// ---------- top-level blocks ----------

export type WikiBlockKind = "frontmatter" | "heading" | "paragraph" | "list" | "code" | "table" | "blockquote" | "thematicBreak" | "html" | "other";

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
  const bodyOffset = parseWikiFrontmatter(markdown).bodyOffset;
  const frontmatter: WikiBlock[] = bodyOffset ? [{
    kind: "frontmatter", source: markdown.slice(0, bodyOffset), signature: "frontmatter", attrs: {},
    position: { start: 0, end: bodyOffset },
  }] : [];
  if (markdown.length > 200_000) {
    const sections = splitCommentSections(markdown);
    let offset = bodyOffset;
    return [...frontmatter, ...sections.flatMap(({ markdown: section }) => {
      const start = offset;
      offset += section.length;
      const blocks = section.length > 200_000 ? [wholeBodyBlock(section)] : splitWikiBlocks(section);
      return blocks.map((block) => ({ ...block, position: { start: start + block.position.start, end: start + block.position.end } }));
    })];
  }
  const tree = fromMarkdown(markdown.slice(bodyOffset));
  const blocks: WikiBlock[] = [...frontmatter];
  for (const node of tree.children) {
    const start = bodyOffset + (node.position?.start?.offset ?? 0);
    const end = bodyOffset + (node.position?.end?.offset ?? markdown.length - bodyOffset);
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
