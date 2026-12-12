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
// the source both sides agree on. The Wiki heading plugin extends the shared
// pipeline with the section IDs used by the outline and deep links.

import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import type { ComponentPropsWithoutRef } from "react";
import type { Root } from "hast";
import { visit } from "unist-util-visit";
import { cn } from "@multica/ui/lib/utils";
import { useConfigStore } from "@multica/core/config";
import { issueStatusCategory } from "@multica/core/issues";
import { issueRouteRef, paths, useWorkspaceSlug } from "@multica/core/paths";
import type { Issue, IssueStatus } from "@multica/core/types";
import { markdownUrlTransform } from "@multica/ui/markdown";
import type { WikiLink, WikiRelatedIssue, WikiTreeSection } from "@multica/core/api";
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
import { rendersAsPlainText } from "../../rich-content/markdown-limit";
import { RichTableSourceContext } from "../../rich-content/rich-table";
import { getTextContent } from "../../rich-content/rich-table-model";
import { preprocessMarkdown } from "../../editor/utils/preprocess";
import { highlightToHtml } from "../../editor/utils/highlight-markdown";
import { useLinkHover, LinkHoverCard } from "../../editor/link-hover-card";
import { StatusIcon } from "../../issues/components/status-icon";
import { IssueHoverCard } from "../../issues/components/issue-hover-card";
import { useIssuePeekActions } from "../../issues/surface/peek-context";
import { AppLink, useOptionalNavigation } from "../../navigation";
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
  /** Pre-resolved issue summaries from getProjectWikiPage mentioned_issues. */
  mentionedIssues?: readonly WikiRelatedIssue[];
  /** Workspace slug for navigable issue chips when rendered outside WorkspaceSlugProvider. */
  workspaceSlug?: string;
  /** Workspace status color/icon resolvers shared from the wiki shell. */
  statusColorOf?: (status: string) => string | null | undefined;
  statusIconOf?: (status: string) => string | null | undefined;
  /** Extra chip data for the hover preview card, keyed by target slug. */
  pageMeta?: ReadonlyMap<string, WikiPageMeta>;
  onPreview?: (slug: string) => void;
  onNavigate?: (target: WikiLinkTarget) => void;
  /** Missing target clicked: create a page with the link text as its title. */
  onCreateMissing?: (title: string) => void;
  /** When true, skip per-instance useLinkHover + LinkHoverCard (hoisted to outer article). */
  disableLinkHover?: boolean;
  className?: string;
}

/** Provides wiki link hover-preview metadata without triggering section ReactMarkdown re-renders. */
export const WikiPageMetaContext = createContext<ReadonlyMap<string, WikiPageMeta> | undefined>(undefined);

const WIKI_LINK_PATTERN = /\[\[([^\]]+)\]\]/g;
const BARE_ISSUE_IDENTIFIER_PATTERN = /(?<![A-Za-z0-9_.-])([A-Z][A-Z0-9]*-\d+)(?![A-Za-z0-9_-])/g;
const WIKI_ISSUE_CHIP_CLASS =
  "issue-mention inline-flex min-w-0 max-w-[min(18rem,100%)] items-center gap-1.5 rounded-md border mx-0.5 px-2 py-0.5 text-caption cursor-pointer hover:bg-accent transition-colors";

function isPeekClick(event: React.MouseEvent) {
  return (
    event.button === 0 &&
    event.shiftKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey
  );
}

export interface WikiIssueChipProps {
  issue: WikiRelatedIssue;
  workspaceSlug?: string;
  statusColorOf?: (status: string) => string | null | undefined;
  statusIconOf?: (status: string) => string | null | undefined;
}

/** Lightweight issue chip backed by server-returned summary fields. Never
 *  triggers per-chip /api/issues fetches or pollutes issueKeys.detail; lazily
 *  mounts IssueHoverCard only when hovered or focused. */
export function WikiIssueChip({ issue, workspaceSlug, statusColorOf, statusIconOf }: WikiIssueChipProps) {
  const contextSlug = useWorkspaceSlug();
  const slug = contextSlug ?? workspaceSlug;
  const hasNavigation = !!useOptionalNavigation();
  const peek = useIssuePeekActions();
  const [hoverArmed, setHoverArmed] = useState(false);
  const hostRef = useRef<HTMLSpanElement>(null);
  const pointerInsideRef = useRef(false);
  const focusInsideRef = useRef(false);

  useEffect(() => {
    if (!hoverArmed) return;
    const trigger = hostRef.current?.querySelector<HTMLElement>('[data-slot="hover-card-trigger"]');
    if (!trigger) return;
    if (pointerInsideRef.current) {
      if (typeof PointerEvent !== "undefined") {
        trigger.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      }
      trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    } else if (focusInsideRef.current) {
      trigger.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    }
  }, [hoverArmed]);

  const category = issueStatusCategory({
    status: issue.status as IssueStatus,
    status_category: issue.statusCategory as Issue["status_category"],
  }) ?? undefined;

  const chipBody = (
    <span className={WIKI_ISSUE_CHIP_CLASS}>
      <StatusIcon
        status={issue.status}
        category={category}
        color={statusColorOf?.(issue.status)}
        icon={statusIconOf?.(issue.status)}
        className="h-3.5 w-3.5 shrink-0"
      />
      <span className="font-medium text-muted-foreground shrink-0">
        {issue.identifier}
      </span>
      {/* data-issue-chip-title: excluded by indexWikiCommentText so UTF-16 comment offsets stay aligned with the server. */}
      <span data-issue-chip-title="" className="min-w-0 truncate text-foreground">
        {issue.title}
      </span>
    </span>
  );

  if (!slug || !hasNavigation) {
    return chipBody;
  }

  const linkNode = (
    <AppLink
      href={paths.workspace(slug).issueDetail(issueRouteRef({ id: issue.id, identifier: issue.identifier }))}
      newTabTitle={issue.identifier}
      className="issue-mention align-middle"
      onMouseDown={
        peek
          ? (event) => {
              if (isPeekClick(event)) event.preventDefault();
            }
          : undefined
      }
      onClick={
        peek
          ? (event) => {
              if (!isPeekClick(event)) return;
              event.preventDefault();
              peek.toggle(issue.id);
            }
          : undefined
      }
    >
      {chipBody}
    </AppLink>
  );

  return (
    <span
      ref={hostRef}
      onPointerEnter={(event) => {
        if (event.pointerType === "touch") return;
        pointerInsideRef.current = true;
        if (!hoverArmed) setHoverArmed(true);
      }}
      onPointerLeave={() => {
        pointerInsideRef.current = false;
      }}
      onFocus={() => {
        focusInsideRef.current = true;
        if (!hoverArmed) setHoverArmed(true);
      }}
      onBlur={() => {
        focusInsideRef.current = false;
      }}
    >
      {hoverArmed ? (
        <IssueHoverCard issueId={issue.id} fallbackLabel={issue.identifier}>
          {linkNode}
        </IssueHoverCard>
      ) : (
        linkNode
      )}
    </span>
  );
}

function rehypeWikiHeadingAnchors(anchors: readonly string[]) {
  return (tree: Root) => {
    let index = 0;
    visit(tree, "element", (node) => {
      if (!/^h[1-3]$/.test(node.tagName)) return;
      const anchor = anchors[index++];
      if (anchor) node.properties.id = `s-${anchor}`;
    });
  };
}

function WikiLinkChip({ link, raw, meta, onPreview, onNavigate, onCreateMissing }: {
  link: WikiLink | undefined;
  raw: string;
  meta?: ReadonlyMap<string, WikiPageMeta>;
  onPreview?: (slug: string) => void;
  onNavigate?: (target: WikiLinkTarget) => void;
  onCreateMissing?: (title: string) => void;
}) {
  const { t } = useT("engineering");
  const contextMeta = useContext(WikiPageMetaContext);
  const resolvedMeta = meta ?? contextMeta;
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
  const info = link.targetSlug ? resolvedMeta?.get(link.targetSlug) : undefined;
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
        className="pointer-events-none absolute bottom-full left-0 z-30 w-72 -translate-y-1 rounded-md border bg-canvas p-2 text-body opacity-0 shadow-menu transition-opacity delay-200 group-hover/wiki-link:pointer-events-auto group-hover/wiki-link:opacity-100 group-focus-within/wiki-link:pointer-events-auto group-focus-within/wiki-link:opacity-100"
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

/** Elements whose children never carry wiki links or bare issue chips:
 * code/pre/a and the chips and entity cards the pipeline already rendered. */
const WIKI_LINK_STOP_TYPES = new Set<unknown>(["code", "pre", "a", RichCode, RichLink, WikiLinkChip, WikiIssueChip]);

type WikiInlineRenderInput = Pick<
  WikiMarkdownProps,
  "pageMeta" | "onPreview" | "onNavigate" | "onCreateMissing" | "workspaceSlug" | "statusColorOf" | "statusIconOf"
>;

function replaceBareIssueIdentifiers(
  text: string,
  mentionedIssues: ReadonlyMap<string, WikiRelatedIssue>,
  props: WikiInlineRenderInput,
  keyPrefix: string,
): ReactNode {
  if (!text || mentionedIssues.size === 0 || !text.includes("-")) return text;
  BARE_ISSUE_IDENTIFIER_PATTERN.lastIndex = 0;
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_ISSUE_IDENTIFIER_PATTERN.exec(text)) !== null) {
    const identifier = match[1];
    if (!identifier) continue;
    const issue = mentionedIssues.get(identifier);
    if (!issue) continue;
    const start = match.index;
    const end = start + identifier.length;
    const after = text[end];
    if (after === "." && /[A-Za-z0-9]/.test(text[end + 1] ?? "")) continue;
    if (after === "/" || text[start - 1] === "/") continue;
    if (start > lastIndex) nodes.push(text.slice(lastIndex, start));
    nodes.push(
      <WikiIssueChip
        key={`${keyPrefix}-${start}-${identifier}`}
        issue={issue}
        workspaceSlug={props.workspaceSlug}
        statusColorOf={props.statusColorOf}
        statusIconOf={props.statusIconOf}
      />,
    );
    lastIndex = end;
  }
  if (lastIndex === 0) return text;
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

/** Replace `[[…]]` and matched bare issue identifiers inside plain text
 * children at any inline depth: `**[[page]]**`, `*OL-12*` and `<mark>…</mark>`
 * all resolve, while code, existing links and already-built chips stay put. */
function withWikiLinks(
  children: ReactNode,
  links: Map<string, WikiLink>,
  mentionedIssues: ReadonlyMap<string, WikiRelatedIssue>,
  props: WikiInlineRenderInput,
): ReactNode {
  const replaceText = (text: string): ReactNode => {
    if (!text.includes("[[")) {
      return replaceBareIssueIdentifiers(text, mentionedIssues, props, "issue");
    }
    const parts = text.split(WIKI_LINK_PATTERN);
    if (parts.length === 1) {
      return replaceBareIssueIdentifiers(text, mentionedIssues, props, "issue");
    }
    return parts.map((part, index) => index % 2 === 0
      ? replaceBareIssueIdentifiers(part, mentionedIssues, props, `p${index}`)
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

export function WikiMarkdown(props: WikiMarkdownProps) {
  if (rendersAsPlainText(props.markdown)) return <pre id={props.sections?.[0] ? `s-${props.sections[0].anchor}` : undefined} className={cn("max-h-[70vh] overflow-auto whitespace-pre-wrap break-words text-caption", props.className)}>{props.markdown}</pre>;
  return <RichWikiMarkdown {...props} />;
}

function RichWikiMarkdown({
  markdown,
  sections,
  links,
  mentionedIssues,
  workspaceSlug,
  statusColorOf,
  statusIconOf,
  pageMeta,
  onPreview,
  onNavigate,
  onCreateMissing,
  disableLinkHover = false,
  className,
}: WikiMarkdownProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const hover = useLinkHover(wrapperRef, disableLinkHover);
  const { t } = useT("engineering");
  const cdnDomain = useConfigStore((s) => s.cdnDomain);
  const linkMap = useMemo(() => new Map((links ?? []).map((link) => [link.raw, link])), [links]);
  const useMentionedIssues = mentionedIssues !== undefined;
  const mentionedIssueMap = useMemo(
    () => new Map((mentionedIssues ?? []).map((issue) => [issue.identifier, issue])),
    [mentionedIssues],
  );

  // When the caller supplies pre-fetched mentionedIssues (the main Wiki reader),
  // disable bare identifier autolinking so matched identifiers render directly
  // without per-identifier /api/issues lookups. Secondary views without
  // mentionedIssues (editor preview, history snapshot, diff) keep default
  // autolinking intact.
  const processed = useMemo(
    () => highlightToHtml(preprocessMarkdown(markdown, { cdnDomain, autolinkIssueIdentifiers: !useMentionedIssues })),
    [markdown, cdnDomain, useMentionedIssues],
  );
  const closedFences = useMemo(() => computeClosedFences(processed), [processed]);
  const tableSource = useMemo(() => ({ source: markdown, rendered: processed }), [markdown, processed]);

  // When the caller supplies server-authoritative section anchors, adopt them
  // directly and skip per-section scanSections(markdown). Otherwise derive
  // locally with the shared reference implementation.
  const headingAnchors = useMemo(() => {
    if (sections !== undefined) return sections.map((section) => section.anchor);
    return scanSections(markdown).map((section) => section.anchor);
  }, [markdown, sections]);

  // Assign IDs during Markdown processing so React can render a heading more than once.
  const rehypePlugins = useMemo<typeof REHYPE_PLUGINS>(
    () => [...REHYPE_PLUGINS, [rehypeWikiHeadingAnchors, headingAnchors]],
    [headingAnchors],
  );
  // Keep component identities stable when a preview arrives, preserving focused links.
  const renderInput = useRef<WikiInlineRenderInput>({
    pageMeta, onPreview, onNavigate, onCreateMissing, workspaceSlug, statusColorOf, statusIconOf,
  });
  renderInput.current = {
    pageMeta, onPreview, onNavigate, onCreateMissing, workspaceSlug, statusColorOf, statusIconOf,
  };
  const components = useMemo<Components>(() => {
    const wrap = (Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6") =>
      function WikiMarkdownHeading({ id, children }: ComponentPropsWithoutRef<"h2">) {
        return <Tag id={id} className="scroll-mt-16">{withWikiLinks(children, linkMap, mentionedIssueMap, renderInput.current)}</Tag>;
      };
    const inline = (Tag: "p" | "li" | "blockquote" | "td" | "th") =>
      function WikiMarkdownInline({ children }: { children?: ReactNode }) {
        return <Tag>{withWikiLinks(children, linkMap, mentionedIssueMap, renderInput.current)}</Tag>;
      };
    return {
      ...COMPONENTS,
      h1: wrap("h1"), h2: wrap("h2"), h3: wrap("h3"),
      h4: wrap("h4"), h5: wrap("h5"), h6: wrap("h6"),
      p: inline("p"), li: inline("li"), blockquote: inline("blockquote"), td: inline("td"), th: inline("th"),
      pre: WikiPre,
    };
  }, [linkMap, mentionedIssueMap]);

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
            rehypePlugins={rehypePlugins}
            urlTransform={markdownUrlTransform}
            components={components}
          >
            {processed}
          </ReactMarkdown>
        </RichTableSourceContext.Provider>
      </ClosedFenceContext.Provider>
      {!disableLinkHover ? <LinkHoverCard {...hover} /> : null}
    </div>
  );
}
