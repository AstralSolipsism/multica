// Wiki link resolution reference implementation (OL-1329 contract §7.2).
//
// This module is the vitest-side mirror of the server's WikiIndex semantics
// and is locked against the same golden fixture as the Go tests
// (server/internal/engineering/testdata/wikilinks.json). The reader keeps
// using server-provided `links`; history and editor snapshots reuse this
// module with tree sections, without revision-API changes or extra requests.

import type { Nodes } from "mdast";
import { normalizeWikiLinkRaw, parseWikiMarkdown } from "./wiki-markdown";
import type { WikiLink } from "../api/labrastro-engineering-schemas";
import { splitCommentSections } from "./baseline-comment-anchors";
import { parseWikiFrontmatter } from "./wiki-frontmatter";

export interface WikiLinkPageInput {
  slug: string;
  title: string;
  /** Full content is optional when the tree already supplied parsed sections. */
  content?: string;
  sections?: readonly WikiLinkSection[];
  aliases?: readonly string[];
  archived?: boolean;
}

export interface WikiLinkSection {
  anchor: string;
  title: string;
}

export type WikiLinkKind = "page" | "milestone";
export type WikiLinkState = "missing" | "resolved" | "ambiguous";

export interface WikiLinkResolution {
  kind: WikiLinkKind;
  state: WikiLinkState;
  targetSlug: string;
  sectionAnchor: string;
  display: string;
}

export interface WikiForwardLink extends WikiLinkResolution {
  raw: string;
}

export interface WikiBacklink {
  slug: string;
  sectionAnchor: string;
}

export interface WikiLinkIndex {
  /** Unarchived pages in the order they were supplied. */
  readonly pages: readonly WikiLinkPageInput[];
  resolve(fromSlug: string, raw: string): WikiLinkResolution;
  linksFor(slug: string): WikiForwardLink[];
  backlinksFor(slug: string): WikiBacklink[];
}

function scanLinks(content: string, visit: (raw: string, embed: boolean) => void): void {
  if (!content.includes("[[")) return;
  function walk(node: Nodes) {
    if (node.type === "wikiLink" || node.type === "wikiEmbed") {
      const embed = node.type === "wikiEmbed";
      if (!embed || !wikiAttachmentEmbedKind(node.value)) visit(node.value, embed);
    } else if ("children" in node) {
      for (const child of node.children) walk(child);
    }
  }
  walk(parseWikiMarkdown(parseWikiFrontmatter(content).body));
}

export function extractLinks(content: string): string[] {
  const out: string[] = [];
  scanLinks(content, (raw) => out.push(raw));
  return out;
}

/** Standalone and inline page embeds; attachment embeds never become page edges. */
export function extractWikiEmbeds(content: string): string[] {
  const out: string[] = [];
  scanLinks(content, (raw, embed) => { if (embed) out.push(raw); });
  return out;
}

interface WikiLinkLookup {
  bySlug: Map<string, number>;
  byTitle: Map<string, number[]>;
  byAlias: Map<string, number[]>;
  byAnchor: Map<string, { page: number; anchor: string }[]>;
}

const lookupCache = new WeakMap<readonly WikiLinkPageInput[], WikiLinkLookup>();

function buildLookup(pages: readonly WikiLinkPageInput[]): WikiLinkLookup {
  const cached = lookupCache.get(pages);
  if (cached) return cached;
  const bySlug = new Map(pages.map((page, i) => [page.slug, i]));
  const byTitle = new Map<string, number[]>();
  const byAlias = new Map<string, number[]>();
  const byAnchor = new Map<string, { page: number; anchor: string }[]>();
  pages.forEach((page, i) => {
    const titles = byTitle.get(page.title.toLowerCase()) ?? [];
    titles.push(i);
    byTitle.set(page.title.toLowerCase(), titles);
    const metadata = page.content && (!page.aliases || !page.sections) ? parseWikiFrontmatter(page.content) : undefined;
    const aliases = page.aliases ?? metadata?.aliases ?? [];
    const seenAliases = new Set<string>();
    for (const alias of aliases) {
      const key = alias.toLowerCase();
      if (!key || seenAliases.has(key)) continue;
      seenAliases.add(key);
      const matches = byAlias.get(key) ?? [];
      matches.push(i);
      byAlias.set(key, matches);
    }
    const seen = new Set<string>();
    const sections = page.sections ?? splitCommentSections(metadata?.body ?? "", 0).filter((s) => s.level > 0);
    for (const sec of sections) {
      for (const key of [sec.anchor.toLowerCase(), sec.title.toLowerCase()]) {
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const addrs: { page: number; anchor: string }[] = byAnchor.get(key) ?? [];
        addrs.push({ page: i, anchor: sec.anchor });
        byAnchor.set(key, addrs);
      }
    }
  });
  const lookup = { bySlug, byTitle, byAlias, byAnchor };
  lookupCache.set(pages, lookup);
  return lookup;
}

export function parseWikiLinkRaw(raw: string): { target: string; section: string; display: string } {
  const value = normalizeWikiLinkRaw(raw);
  let hash = -1, pipe = value.length;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "#" && hash < 0) hash = i;
    if (value[i] === "|") {
      pipe = i;
      break;
    }
  }
  return {
    target: value.slice(0, hash < 0 ? pipe : hash).trim(),
    section: hash < 0 ? "" : value.slice(hash + 1, pipe).trim(),
    display: value.slice(pipe + 1).trim() || value.slice(0, pipe).trim(),
  };
}

const imageExtensions = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp", "ico"]);

export function wikiAttachmentFilename(target: string) {
  return target.startsWith("assets/") ? target.slice(7) : target;
}

/** Attachment wins only for a bare filename without a section; paths stay page targets. */
export function wikiAttachmentEmbedKind(raw: string): "image" | "html" | null {
  const { target, section } = parseWikiLinkRaw(raw);
  const clean = wikiAttachmentFilename(target);
  if (section || clean.includes("/") || clean.includes("\\")) return null;
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return null;
  const extension = clean.slice(dot + 1).toLowerCase();
  if (imageExtensions.has(extension)) return "image";
  if (extension === "htm" || extension === "html") return "html";
  return null;
}

function isMilestone(target: string) {
  if (!target.startsWith("milestone:") && !target.startsWith("stage:")) return false;
  const number = target.slice(target.indexOf(":") + 1);
  if (!number || number[0] === "0") return false;
  for (const char of number) if (char < "0" || char > "9") return false;
  return true;
}

/** Resolve `[[raw]]` written on the page identified by `fromSlug`. */
export function resolveWikiLink(index: WikiLinkIndex, fromSlug: string, raw: string): WikiLinkResolution {
  const pages = index.pages;
  const { target, section, display } = parseWikiLinkRaw(raw);
  const result: WikiLinkResolution = { kind: "page", state: "missing", targetSlug: "", sectionAnchor: "", display };
  if (section === "" && isMilestone(target)) return { ...result, kind: "milestone", state: "resolved" };
  const { bySlug, byTitle, byAlias, byAnchor } = buildLookup(pages);
  const resolveSection = (pageIndex: number): WikiLinkResolution => {
    const page = pages[pageIndex];
    if (!page) return result;
    const match = byAnchor.get(section.toLowerCase())?.find((addr) => addr.page === pageIndex);
    if (match) return { ...result, state: "resolved", targetSlug: page.slug, sectionAnchor: match.anchor };
    return { ...result, state: "missing", targetSlug: page.slug };
  };
  if (target === "") return resolveSection(bySlug.get(fromSlug) ?? -1);
  const key = target.toLowerCase();
  const slugIndex = bySlug.get(target);
  const matches = slugIndex === undefined ? byTitle.get(key) ?? byAlias.get(key) : [slugIndex];
  if (matches && matches.length > 1) return { ...result, state: "ambiguous" };
  const hit = matches?.[0];
  if (hit !== undefined) {
    return section ? resolveSection(hit) : { ...result, state: "resolved", targetSlug: pages[hit]!.slug };
  }
  if (section === "") {
    const addrs: { page: number; anchor: string }[] = byAnchor.get(key) ?? [];
    const only = addrs[0];
    if (addrs.length === 1 && only) {
      return { ...result, state: "resolved", targetSlug: pages[only.page]?.slug ?? "", sectionAnchor: only.anchor };
    }
    if (addrs.length > 1) {
      const uniqueSlugs = new Set(addrs.map((addr) => pages[addr.page]?.slug ?? ""));
      if (uniqueSlugs.size > 1) return { ...result, state: "ambiguous" };
    }
  }
  return result;
}

/**
 * Extract and resolve every distinct link in one or more Markdown snapshots.
 * Passing both diff sides keeps links that only exist in the historical side.
 */
export function resolveWikiLinks(
  index: WikiLinkIndex,
  fromSlug: string,
  markdown: string | readonly string[],
): WikiLink[] {
  const sources = typeof markdown === "string" ? [markdown] : markdown;
  const seen = new Set<string>();
  const out: WikiLink[] = [];
  for (const source of sources) {
    for (const raw of extractLinks(source)) {
      if (seen.has(raw)) continue;
      seen.add(raw);
      const resolved = resolveWikiLink(index, fromSlug, raw);
      const { target, section } = parseWikiLinkRaw(raw);
      out.push({
        raw,
        display: resolved.display,
        target,
        section,
        kind: resolved.kind,
        state: resolved.state,
        targetSlug: resolved.targetSlug || null,
        sectionAnchor: resolved.sectionAnchor || null,
        candidates: [],
      });
    }
  }
  return out;
}

/** Build the resolution index over the unarchived pages of a wiki. */
export function buildWikiLinkIndex(allPages: readonly WikiLinkPageInput[]): WikiLinkIndex {
  const pages = allPages.filter((page) => !page.archived);
  const index: WikiLinkIndex = {
    pages,
    resolve: (fromSlug, raw) => resolveWikiLink(index, fromSlug, raw),
    linksFor(slug: string): WikiForwardLink[] {
      const page = pages.find((item) => item.slug === slug);
      if (!page) return [];
      return extractLinks(page.content ?? "").map((raw) => ({ raw, ...index.resolve(slug, raw) }));
    },
    backlinksFor(slug: string): WikiBacklink[] {
      const out: WikiBacklink[] = [];
      pages.forEach((page) => {
        if (page.slug === slug || !(page.content ?? "").includes("[[")) return;
        for (const link of index.linksFor(page.slug)) {
          if (link.kind === "page" && link.state === "resolved" && link.targetSlug === slug) {
            out.push({ slug: page.slug, sectionAnchor: link.sectionAnchor });
          }
        }
      });
      return out;
    },
  };
  return index;
}
