// Wiki link resolution reference implementation (OL-1329 contract §7.2).
//
// This module is the vitest-side mirror of the server's WikiIndex semantics
// and is locked against the same golden fixture as the Go tests
// (server/internal/engineering/testdata/wikilinks.json). The reader keeps
// using server-provided `links`; history and editor snapshots reuse this
// module with tree sections, without revision-API changes or extra requests.

import type { WikiLink } from "../api/labrastro-engineering-schemas";
import { parseWikiFrontmatter } from "./wiki-frontmatter";

export interface WikiLinkPageInput {
  slug: string;
  title: string;
  /** Full content is optional when the tree already supplied parsed sections. */
  content?: string;
  sections?: readonly WikiLinkSection[];
  aliases?: readonly string[];
  tags?: readonly string[];
  archived?: boolean;
}

export interface WikiLinkSection {
  anchor: string;
  title: string;
}

export type WikiLinkKind = "page" | "stage";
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

/**
 * Section anchors: explicit [KEY] prefix wins; H3 nests under its parent
 * (parent / child); duplicates get " (2)". Fences are skipped, mirroring the
 * server's scanHeadings.
 */
export function scanSections(content: string): WikiLinkSection[] {
  const out: WikiLinkSection[] = [];
  const seen = new Set<string>();
  const nextSuffix = new Map<string, number>();
  let parent = "";
  let inFence = false;
  for (const line of parseWikiFrontmatter(content).body.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence || !trimmed.match(/^(```|~~~)\s*$/);
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    let key = (match[2] ?? "").replace(/\s+/g, " ").trim();
    const explicit = /^\[([^\]]+)\]\s*(.*)$/.exec(key);
    let title = key;
    const level = match[1]?.length ?? 2;
    if (explicit) {
      key = explicit[1] ?? key;
      title = explicit[2] ?? title;
    } else if (level === 3 && parent) {
      key = `${parent} / ${key}`;
    }
    const base = key;
    for (let n = nextSuffix.get(base) ?? 2; seen.has(key); n++) {
      key = `${base} (${n})`;
      nextSuffix.set(base, n + 1);
    }
    seen.add(key);
    if (level < 3) parent = key;
    out.push({ anchor: key, title });
  }
  return out;
}

/**
 * Goldmark-AST-equivalent extraction: `[[…]]` outside inline code and fences,
 * in document order.
 */
function scanLinks(content: string, visit: (raw: string, embed: boolean) => void): void {
  let inFence = false;
  for (const line of parseWikiFrontmatter(content).body.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence || !trimmed.match(/^(```|~~~)\s*$/);
      continue;
    }
    if (inFence) continue;
    // Strip inline code spans before scanning, mirroring the AST skip.
    const withoutCode = line.replace(/`[^`\n]*`/g, " ");
    for (const match of withoutCode.matchAll(/\[\[([^\][\r\n]+)\]\]/g)) {
      const raw = match[1] as string;
      const embed = match.index > 0 && withoutCode[match.index - 1] === "!";
      if (embed && wikiAttachmentEmbedKind(raw)) continue;
      visit(raw, embed);
    }
  }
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
    const aliases = page.aliases ?? (page.content ? parseWikiFrontmatter(page.content).aliases : []);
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
    for (const sec of page.sections ?? scanSections(page.content ?? "")) {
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
  const [targetWithSection, rawDisplay] = raw.split("|") as [string, string | undefined];
  const display = rawDisplay !== undefined && rawDisplay.trim() !== "" ? rawDisplay : targetWithSection;
  const hash = targetWithSection.indexOf("#");
  const target = (hash === -1 ? targetWithSection : targetWithSection.slice(0, hash)).trim();
  const section = hash === -1 ? "" : targetWithSection.slice(hash + 1).trim();
  return { target, section, display };
}

const IMAGE_EMBED = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i;
const HTML_EMBED = /\.html?$/i;

/** Attachment wins only for a bare filename without a section; paths stay page targets. */
export function wikiAttachmentEmbedKind(raw: string): "image" | "html" | null {
  const { target, section } = parseWikiLinkRaw(raw);
  const clean = target.replace(/^assets\//, "");
  if (section || /[\\/]/.test(clean)) return null;
  if (IMAGE_EMBED.test(clean)) return "image";
  if (HTML_EMBED.test(clean)) return "html";
  return null;
}

/** Resolve `[[raw]]` written on the page identified by `fromSlug`. */
export function resolveWikiLink(index: WikiLinkIndex, fromSlug: string, raw: string): WikiLinkResolution {
  const pages = index.pages;
  const fromPage = pages.findIndex((page) => page.slug === fromSlug);
  const { target, section, display } = parseWikiLinkRaw(raw);
  const result: WikiLinkResolution = { kind: "page", state: "missing", targetSlug: "", sectionAnchor: "", display };
  if (/^stage:[1-9][0-9]*$/.test(raw)) return { ...result, kind: "stage", state: "resolved" };
  const { bySlug, byTitle, byAlias, byAnchor } = buildLookup(pages);
  const resolveSection = (pageIndex: number): WikiLinkResolution => {
    const page = pages[pageIndex];
    if (!page) return result;
    for (const sec of page.sections ?? scanSections(page.content ?? "")) {
      if (sec.anchor.toLowerCase() === section.toLowerCase() || sec.title.toLowerCase() === section.toLowerCase()) {
        return { ...result, state: "resolved", targetSlug: page.slug, sectionAnchor: sec.anchor };
      }
    }
    return { ...result, state: "missing", targetSlug: page.slug };
  };
  if (target === "") return fromPage >= 0 && fromPage < pages.length ? resolveSection(fromPage) : result;
  const slugIndex = bySlug.get(target);
  if (slugIndex !== undefined) {
    const slugPage = pages[slugIndex];
    if (slugPage) {
      return section === "" ? { ...result, state: "resolved", targetSlug: slugPage.slug } : resolveSection(slugIndex);
    }
  }
  const titleMatches: number[] = byTitle.get(target.toLowerCase()) ?? [];
  if (titleMatches.length > 1) return { ...result, state: "ambiguous" };
  const titleIndex = titleMatches[0];
  if (titleMatches.length === 1 && titleIndex !== undefined) {
    const titlePage = pages[titleIndex];
    if (titlePage) {
      return section === "" ? { ...result, state: "resolved", targetSlug: titlePage.slug } : resolveSection(titleIndex);
    }
  }
  const aliasMatches = byAlias.get(target.toLowerCase()) ?? [];
  if (aliasMatches.length > 1) return { ...result, state: "ambiguous" };
  const aliasIndex = aliasMatches[0];
  if (aliasIndex !== undefined) {
    const aliasPage = pages[aliasIndex];
    if (aliasPage) {
      return section === "" ? { ...result, state: "resolved", targetSlug: aliasPage.slug } : resolveSection(aliasIndex);
    }
  }
  if (section === "") {
    const addrs: { page: number; anchor: string }[] = byAnchor.get(target.toLowerCase()) ?? [];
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
