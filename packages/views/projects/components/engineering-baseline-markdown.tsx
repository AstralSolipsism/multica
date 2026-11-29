"use client";

// WikiMarkdown: the tree-wiki markdown renderer (OL-1329, OL-1373).
//
// It assembles the SAME single-source readonly pipeline RichContent uses —
// preprocessMarkdown → highlightToHtml → react-markdown with REMARK_PLUGINS /
// REHYPE_PLUGINS / markdownUrlTransform / the shared COMPONENTS map — and
// layers exactly the two wiki concerns on top:
// - heading ids `s-<anchor>` taken from the tree sections data, so the outline
//   rail and search jumps address the exact nodes the server indexed;
// - `[[双链]]` chips resolved through the page's `links` data (resolved links
//   render as chips with a hover preview card; ambiguous/missing targets render
//   as dashed chips and missing ones offer one-click creation), injected
//   recursively through inline children so `**[[page]]**` works too.
// Upgraded mermaid/html fences keep their raw source on a
// `data-wiki-comment-source` wrapper so text-selection comment anchors index
// the source both sides agree on. There is deliberately NO second plugin set
// here: every rendering fix lands for chat, issues and the wiki at once.

import { Children, cloneElement, isValidElement, useMemo, useRef, type ReactNode } from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import type { ComponentPropsWithoutRef } from "react";
import { cn } from "@multica/ui/lib/utils";
import { useConfigStore } from "@multica/core/config";
import { markdownUrlTransform } from "@multica/ui/markdown";
import type { WikiLink, WikiTreeSection } from "@multica/core/api";
import { scanSections } from "@multica/core/projects/wikilink-resolution";
import {
  COMPONENTS,
  REMARK_PLUGINS,
  REHYPE_PLUGINS,
  ClosedFenceContext,
  RichCode,
  RichLink,
  RichPre,
  computeClosedFences,
  readFencedCodeChild,
  shouldUpgradeFence,
  useClosedFence,
} from "../../rich-content";
import { RichTableSourceContext } from "../../rich-content/rich-table";
import { getTextContent } from "../../rich-content/rich-table-model";
import { preprocessMarkdown } from "../../editor/utils/preprocess";
import { highlightToHtml } from "../../editor/utils/highlight-markdown";
import { useLinkHover, LinkHoverCard } from "../../editor/link-hover-card";
import { useT } from "../../i18n";

export interface WikiLinkTarget {
  slug: string;
  anchor?: string;
}

export interface WikiPageMeta {
  title: string;
  path: string;
  version: number;
  updatedAt: string;
  /** First paragraph of the target page for the hover preview card. */
  snippet?: string;
}

export interface WikiMarkdownProps {
  markdown: string;
  /** Section anchors from the wiki tree, in document order. */
  sections?: readonly WikiTreeSection[];
  /** Link resolution data from getProjectWikiPage with:["links"]. */
  links?: readonly WikiLink[];
  /** Extra chip data for the hover preview card, keyed by target slug. */
  pageMeta?: ReadonlyMap<string, WikiPageMeta>;
  onPreview?: (slug: string) => void;
  onNavigate?: (target: WikiLinkTarget) => void;
  /** Missing target clicked: create a page with the link text as its title. */
  onCreateMissing?: (title: string) => void;
  className?: string;
}

const WIKI_LINK_PATTERN = /\[\[([^\]]+)\]\]/g;

function WikiLinkChip({ link, raw, meta, onPreview, onNavigate, onCreateMissing }: {
  link: WikiLink | undefined;
  raw: string;
  meta?: ReadonlyMap<string, WikiPageMeta>;
  onPreview?: (slug: string) => void;
  onNavigate?: (target: WikiLinkTarget) => void;
  onCreateMissing?: (title: string) => void;
}) {
  const { t } = useT("engineering");
  if (!link) {
    return <code className="rounded-sm bg-muted px-1 py-0.5 text-[0.9em]">[[{raw}]]</code>;
  }
  const label = link.section ? `${link.display} › ${link.section}` : link.display;
  if (link.state === "missing") {
    return (
      <button
        type="button"
        data-wiki-link={link.targetSlug ?? link.target}
        className="rounded-sm border border-dashed border-destructive/60 px-1.5 py-0.5 text-[0.9em] text-destructive hover:bg-destructive/10"
        title={t(($) => $.wiki.linkCreate)}
        onClick={() => onCreateMissing?.(link.target || link.display)}
      >
        {label}
      </button>
    );
  }
  if (link.state !== "resolved") {
    return <span data-wiki-link={link.targetSlug ?? link.target} className="rounded-sm border border-dashed border-muted-foreground/50 px-1.5 py-0.5 text-[0.9em] text-muted-foreground">{label}</span>;
  }
  const info = link.targetSlug ? meta?.get(link.targetSlug) : undefined;
  const chipClass = "wiki-link-chip rounded-sm bg-brand/10 px-1.5 py-0.5 text-[0.9em] text-brand hover:bg-brand/20";
  const navigate = () => onNavigate?.({ slug: link.targetSlug ?? link.target, ...(link.sectionAnchor ? { anchor: link.sectionAnchor } : {}) });
  const preview = () => { if (link.targetSlug) onPreview?.(link.targetSlug); };
  // Keep the preview shell mounted while the lazy query runs so hover CSS
  // starts from the pointer-enter frame rather than inserting under a
  // stationary pointer after the response arrives.
  return (
    <span className="group/wiki-link relative inline-block">
      <button type="button" data-wiki-link={link.targetSlug ?? link.target} className={chipClass} onPointerEnter={preview} onFocus={preview} onClick={navigate}>{label}</button>
      <span
        className="pointer-events-none absolute bottom-full left-0 z-30 w-72 -translate-y-1 rounded-md border bg-canvas p-2 text-body opacity-0 shadow-md transition-opacity delay-200 group-hover/wiki-link:pointer-events-auto group-hover/wiki-link:opacity-100 group-focus-within/wiki-link:pointer-events-auto group-focus-within/wiki-link:opacity-100"
        data-wiki-link-preview
      >
        <span className="block text-micro text-muted-foreground">{info?.path ?? label}</span>
        {info ? (
          <>
            <span className="mt-0.5 block font-medium">{info.title}{link.section ? ` › ${link.section}` : ""}</span>
            {info.snippet ? <span className="mt-1 line-clamp-4 block text-caption text-muted-foreground" data-wiki-link-preview-snippet>{info.snippet}</span> : null}
            <span className="mt-1 block text-caption text-muted-foreground">
              {t(($) => $.wiki.previewVersion, { number: info.version })} · {info.updatedAt}
            </span>
          </>
        ) : null}
      </span>
    </span>
  );
}

/**
 * `pre` override: the shared RichPre decides fence upgrades through the same
 * ClosedFenceContext gate; the wiki only wraps UPGRADED fences (mermaid/html)
 * in a `data-wiki-comment-source` carrier so text-selection comment anchors
 * keep indexing the raw source — the contract the server's
 * `renderedCommentText` reproduces.
 */
function WikiPre({ children }: ComponentPropsWithoutRef<"pre"> & ExtraProps) {
  const { language, offset } = readFencedCodeChild(children);
  const fence = useClosedFence(offset);
  if (shouldUpgradeFence(language, fence != null)) {
    return <div data-wiki-comment-source={getTextContent(children).replace(/\n$/, "")}><RichPre>{children}</RichPre></div>;
  }
  return <RichPre>{children}</RichPre>;
}

function isPropsWithChildren(value: unknown): value is { children?: unknown } {
  return typeof value === "object" && value !== null && "children" in value;
}

/** Elements whose children never carry wiki links: code/pre/a and the chips
 * and entity cards the pipeline already rendered. */
const WIKI_LINK_STOP_TYPES = new Set<unknown>(["code", "pre", "a", RichCode, RichLink, WikiLinkChip]);

/** Replace `[[…]]` inside plain text children with wiki link chips, at any
 * inline depth: `**[[page]]**`, `*[[page]]*` and `<mark>[[page]]</mark>` all
 * resolve, while code, existing links and already-built chips stay put. */
function withWikiLinks(
  children: ReactNode,
  links: Map<string, WikiLink>,
  props: Pick<WikiMarkdownProps, "pageMeta" | "onPreview" | "onNavigate" | "onCreateMissing">,
): ReactNode {
  const replaceText = (text: string): ReactNode => {
    if (!text.includes("[[")) return text;
    const parts = text.split(WIKI_LINK_PATTERN);
    if (parts.length === 1) return text;
    return parts.map((part, index) => index % 2 === 0
      ? part
      : <WikiLinkChip key={`${index}-${part}`} raw={part} link={links.get(part)} meta={props.pageMeta} onPreview={props.onPreview} onNavigate={props.onNavigate} onCreateMissing={props.onCreateMissing} />);
  };
  const visit = (node: ReactNode): ReactNode => {
    if (typeof node === "string") return replaceText(node);
    if (Array.isArray(node)) return Children.map(node, visit);
    if (!isValidElement(node)) return node;
    if (WIKI_LINK_STOP_TYPES.has(node.type)) return node;
    if (isPropsWithChildren(node.props)) {
      const inner = node.props.children;
      if (typeof inner === "string") return cloneElement(node, {}, replaceText(inner));
      if (Array.isArray(inner) || isValidElement(inner)) return cloneElement(node, {}, visit(inner));
    }
    return node;
  };
  return Children.map(children, visit);
}

export function WikiMarkdown({ markdown, sections, links, pageMeta, onPreview, onNavigate, onCreateMissing, className }: WikiMarkdownProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const hover = useLinkHover(wrapperRef);
  const { t } = useT("engineering");
  const cdnDomain = useConfigStore((s) => s.cdnDomain);
  const linkMap = useMemo(() => new Map((links ?? []).map((link) => [link.raw, link])), [links]);

  // Same preprocessing chain as RichContent, so bare issue identifiers become
  // mention chips, CDN file cards resolve and `==highlight==` lowers to
  // <mark> here too. `[[wiki links]]` are protected inside
  // preprocessIssueIdentifiers, so a `[[OL-123]]` target reaches the chip
  // resolver below intact.
  const processed = useMemo(
    () => highlightToHtml(preprocessMarkdown(markdown, { cdnDomain, autolinkIssueIdentifiers: true })),
    [markdown, cdnDomain],
  );
  const closedFences = useMemo(() => computeClosedFences(processed), [processed]);
  const tableSource = useMemo(() => ({ source: markdown, rendered: processed }), [markdown, processed]);

  // Heading anchors mirror the server's scanHeadings exactly: H1–H3 only,
  // explicit [KEY] prefixes, H3 nesting under its parent, " (2)" dedupe —
  // computed locally with the shared reference implementation. When the tree
  // supplies section data, its anchors win (same values, server-authoritative).
  const headingAnchors = useMemo(() => {
    const local = scanSections(markdown).map((section) => section.anchor);
    const list = sections ?? [];
    return local.map((anchor, index) => list[index]?.anchor ?? anchor);
  }, [markdown, sections]);

  // Heading anchors consume the h1–h3 list in document order. The cursor is a
  // ref RESET ON EVERY RENDER: heading components may re-run without the
  // components map being rebuilt (unchanged props), and a closure counter
  // would over-advance there and drop every later id. h4–h6 mirror the
  // server's scanHeadings (H1–H3 only): no id, and they never consume an
  // anchor — otherwise `#### Detail` between two H2s steals the next H2's
  // anchor and creates s-… collisions.
  const headingCursor = useRef(0);
  headingCursor.current = 0;
  // The components map keeps ONE identity per link set. A rebuilt map means
  // new paragraph component types, and react-markdown then remounts every
  // paragraph — a focused wikilink loses focus the moment its preview
  // snippet arrives. The wrappers read the per-render values through this
  // ref instead of closing over them.
  const renderInput = useRef({ headingAnchors, pageMeta, onPreview, onNavigate, onCreateMissing });
  renderInput.current = { headingAnchors, pageMeta, onPreview, onNavigate, onCreateMissing };
  const components = useMemo<Components>(() => {
    const wrap = (Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6", indexed: boolean) =>
      function WikiMarkdownHeading({ children }: { children?: ReactNode }) {
        const anchor = indexed ? renderInput.current.headingAnchors[headingCursor.current++] : undefined;
        return <Tag id={anchor ? `s-${anchor}` : undefined} className="scroll-mt-16">{withWikiLinks(children, linkMap, renderInput.current)}</Tag>;
      };
    const inline = (Tag: "p" | "li" | "blockquote" | "td" | "th") =>
      function WikiMarkdownInline({ children }: { children?: ReactNode }) {
        return <Tag>{withWikiLinks(children, linkMap, renderInput.current)}</Tag>;
      };
    return {
      ...COMPONENTS,
      h1: wrap("h1", true), h2: wrap("h2", true), h3: wrap("h3", true),
      h4: wrap("h4", false), h5: wrap("h5", false), h6: wrap("h6", false),
      p: inline("p"), li: inline("li"), blockquote: inline("blockquote"), td: inline("td"), th: inline("th"),
      pre: WikiPre,
    };
  }, [linkMap]);

  if (!markdown.trim()) return null;
  return (
    <div
      ref={wrapperRef}
      className={cn("rich-text-editor readonly text-body leading-7 [&_li]:my-1 [&_p]:my-2 [&_strong]:font-medium", className)}
      data-wiki-markdown
      data-mc="content"
      aria-label={t(($) => $.wiki.bodyLabel)}
    >
      <ClosedFenceContext.Provider value={closedFences}>
        <RichTableSourceContext.Provider value={tableSource}>
          <ReactMarkdown
            remarkPlugins={REMARK_PLUGINS}
            rehypePlugins={REHYPE_PLUGINS}
            urlTransform={markdownUrlTransform}
            components={components}
          >
            {processed}
          </ReactMarkdown>
        </RichTableSourceContext.Provider>
      </ClosedFenceContext.Provider>
      <LinkHoverCard {...hover} />
    </div>
  );
}
