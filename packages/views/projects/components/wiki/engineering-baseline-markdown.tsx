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
//   as dashed chips and missing ones offer one-click creation), via Wiki mdast nodes.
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
import ReactMarkdown, { type Components, type ExtraProps, type Options as ReactMarkdownOptions } from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import type { ComponentPropsWithoutRef, ComponentType } from "react";
import type { Root } from "hast";
import type { Root as MdastRoot } from "mdast";
import type { Processor } from "unified";
import { normalizeWikiLinkRaw, wikiFromMarkdown, wikiSyntax } from "@multica/core/projects/wiki-markdown";
import { parseWikiLinkRaw } from "@multica/core/projects/wikilink-resolution";
import { visit } from "unist-util-visit";
import { cn } from "@multica/ui/lib/utils";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@multica/ui/components/ui/hover-card";
import { useConfigStore } from "@multica/core/config";
import { issueStatusCategory } from "@multica/core/issues";
import { issueRouteRef, paths, useWorkspaceSlug } from "@multica/core/paths";
import type { Issue, IssueStatus } from "@multica/core/types";
import { markdownUrlTransform } from "@multica/ui/markdown";
import { markdownSanitizeSchema } from "@multica/ui/markdown/sanitize";
import { ChevronRight, List } from "@multica/ui/icons";
import type { WikiLink, WikiRelatedIssue, WikiTreeSection } from "@multica/core/api";
import { splitCommentSections } from "@multica/core/projects/queries";
import { parseWikiFrontmatter } from "@multica/core/projects/wiki-frontmatter";
import {
  COMPONENTS,
  REMARK_PLUGINS,
  REHYPE_PLUGINS,
  FenceGateContext,
  RichCode,
  RichLink,
  RichPre,
  computeFences,
  readFencedCodeChild,
  shouldUpgradeFence,
  useFenceGate,
} from "../../../rich-content";
import { rendersAsPlainText } from "../../../rich-content/markdown-limit";
import { RichTableSourceContext } from "../../../rich-content/rich-table";
import { getTextContent } from "../../../rich-content/rich-table-model";
import { preprocessMarkdown } from "../../../editor/utils/preprocess";
import { highlightToHtml } from "../../../editor/utils/highlight-markdown";
import { useLinkHover, LinkHoverCard } from "../../../editor/link-hover-card";
import { StatusIcon } from "../../../issues/shared/components/status-icon";
import { IssueHoverCard } from "../../../issues/shared/components/issue-hover-card";
import { useIssuePeekActions } from "../../../issues/shared/surface/peek-context";
import { AppLink, useOptionalNavigation } from "../../../navigation";
import { useT } from "../../../i18n";
import { remarkCallout } from "../../../rich-content/remark-callout";
import { remarkWikiCallout, WikiCallout, WikiCalloutTitle } from "./engineering-baseline-callout";
import { C4WikiPage, WikiC4 } from "./engineering-baseline-c4-host";
import { WikiEmbed, WikiEmbedDepthContext, WikiEmbedRuntimeContext, type WikiEmbedRenderInput, type WikiEmbedRuntime } from "./engineering-baseline-embed";
import { WikiMermaidBlock } from "./engineering-baseline-mermaid";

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
  stripFrontmatter?: boolean;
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
  onNavigate?: (target: WikiLinkTarget) => void;
  /** Missing target clicked: create a page with the link text as its title. */
  onCreateMissing?: (title: string) => void;
  /** When true, skip per-instance useLinkHover + LinkHoverCard (hoisted to outer article). */
  disableLinkHover?: boolean;
  /** Full-page context shared by every section renderer for depth=1 transclusions. */
  embedContext?: {
    workspaceId: string;
    projectId: string;
    pageSlug: string;
    pageMarkdown: string;
    autoTargets: ReadonlySet<string>;
  };
  currentSectionAnchor?: string;
  /** Non-text control rendered beside the current section's heading. */
  headingAccessory?: ReactNode;
  className?: string;
}

/** Provides wiki link hover-preview metadata without triggering section ReactMarkdown re-renders. */
export const WikiPageMetaContext = createContext<ReadonlyMap<string, WikiPageMeta> | undefined>(undefined);

function remarkWikiReferences(this: Processor) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(wikiSyntax);
  (data.fromMarkdownExtensions ??= []).push(wikiFromMarkdown);
  return (tree: MdastRoot) => {
    visit(tree, (node, _, parent) => {
      if (node.type !== "wikiLink" && node.type !== "wikiEmbed") return;
      const raw = node.value;
      const embed = node.type === "wikiEmbed";
      if (embed && parent?.type === "paragraph" && parent.children.length === 1 && !parent.data?.hName) {
        parent.data = { hName: "div", hProperties: { dataEmbedRaw: raw }, hChildren: [] };
        return;
      }
      // RichTable reads the text children for sorting, filtering and CSV.
      const { display, section } = parseWikiLinkRaw(raw);
      node.data = {
        hName: "span",
        hProperties: embed ? { dataEmbedRaw: raw } : { dataWikiLinkRaw: raw },
        hChildren: [{ type: "text", value: section ? display + " › " + section : display }],
      };
    });
  };
}

const WIKI_REMARK_PLUGINS: typeof REMARK_PLUGINS = REMARK_PLUGINS.map((plugin) =>
  plugin === remarkCallout ? remarkWikiCallout : plugin
);
WIKI_REMARK_PLUGINS.splice(WIKI_REMARK_PLUGINS.indexOf(remarkWikiCallout) + 1, 0, remarkWikiReferences);

const wikiSanitizeSchema = {
  ...markdownSanitizeSchema,
  attributes: {
    ...markdownSanitizeSchema.attributes,
    blockquote: [...(markdownSanitizeSchema.attributes?.blockquote ?? []), "dataCalloutType", "dataCalloutFold"],
    div: [...(markdownSanitizeSchema.attributes?.div ?? []), "dataCalloutTitle", "dataEmbedRaw"],
    span: [...(markdownSanitizeSchema.attributes?.span ?? []), "dataEmbedRaw", "dataWikiLinkRaw"],
  },
};
const WIKI_REHYPE_PLUGINS: NonNullable<ReactMarkdownOptions["rehypePlugins"]> = REHYPE_PLUGINS.map((plugin) =>
  Array.isArray(plugin) && plugin[0] === rehypeSanitize ? [rehypeSanitize, wikiSanitizeSchema] : plugin
);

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

function WikiLinkChip({ link, raw, meta, onNavigate, onCreateMissing }: {
  link: WikiLink | undefined;
  raw: string;
  meta?: ReadonlyMap<string, WikiPageMeta>;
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
  return (
    <HoverCard>
      <HoverCardTrigger
        delay={200}
        render={<button type="button" data-wiki-link={link.targetSlug ?? link.target} className={chipClass} onClick={navigate} />}
      >
        {label}
      </HoverCardTrigger>
      <HoverCardContent align="start" className="w-72 bg-popover p-2" data-wiki-link-preview>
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
      </HoverCardContent>
    </HoverCard>
  );
}

/**
 * `pre` override: the shared RichPre decides fence upgrades through the same
 * FenceGateContext gate; the wiki only wraps UPGRADED fences (mermaid/html)
 * in a `data-wiki-comment-source` carrier so text-selection comment anchors
 * keep indexing the raw source — the contract the server's
 * `renderedCommentText` reproduces.
 */
function WikiCode({ className, children, node, ...props }: ComponentPropsWithoutRef<"code"> & ExtraProps) {
  const language = /language-(\w+)/.exec(className || "")?.[1];
  const isBlock = !!node?.position && node.position.start.line !== node.position.end.line;
  const { fence } = useFenceGate(node?.position?.start.offset);
  if (isBlock && language === "mermaid" && shouldUpgradeFence(language, fence?.closed === true)) {
    return <WikiMermaidBlock body={String(children).replace(/\n$/, "")} title={fence?.title} />;
  }
  return <RichCode className={className} node={node} {...props}>{children}</RichCode>;
}

function WikiPre({ children }: ComponentPropsWithoutRef<"pre"> & ExtraProps) {
  const { language, offset } = readFencedCodeChild(children);
  const { fence } = useFenceGate(offset);
  const page = useContext(C4WikiPage);
  const depth = useContext(WikiEmbedDepthContext);
  const { t } = useT("engineering");
  if (page && depth === 0 && fence?.closed && (language === "c4" || language === "likec4")) {
    return <div data-wiki-comment-source={getTextContent(children)}>
      <WikiC4 page={page} />
      <details><summary className="cursor-pointer text-caption">{t(($) => $.wiki.editorMarkdownLabel)}</summary>
        <RichPre>{children}</RichPre>
      </details>
    </div>;
  }
  if (shouldUpgradeFence(language, fence?.closed === true)) {
    return <div data-wiki-comment-source={getTextContent(children).replace(/\n$/, "")}><RichPre>{children}</RichPre></div>;
  }
  return <RichPre>{children}</RichPre>;
}

function isPropsWithChildren(value: unknown): value is { children?: unknown } {
  return typeof value === "object" && value !== null && "children" in value;
}

/** Elements whose children never carry bare issue chips:
 * code/pre/a and the chips and entity cards the pipeline already rendered. */
const ISSUE_STOP_TYPES = new Set<unknown>(["code", "pre", "a", RichCode, WikiCode, RichLink, WikiLinkChip, WikiIssueChip]);

type WikiInlineRenderInput = Pick<
  WikiMarkdownProps,
  "pageMeta" | "onNavigate" | "onCreateMissing" | "workspaceSlug" | "statusColorOf" | "statusIconOf"
>;

function replaceBareIssueIdentifiers(
  text: string,
  mentionedIssues: ReadonlyMap<string, WikiRelatedIssue>,
  props: WikiInlineRenderInput,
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
        key={`issue-${start}-${identifier}`}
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

function withBareIssues(
  children: ReactNode,
  mentionedIssues: ReadonlyMap<string, WikiRelatedIssue>,
  props: WikiInlineRenderInput,
): ReactNode {
  if (!mentionedIssues.size) return children;
  const replaceText = (text: string) => replaceBareIssueIdentifiers(text, mentionedIssues, props);
  const visit = (node: ReactNode): ReactNode => {
    if (typeof node === "string") return replaceText(node);
    if (Array.isArray(node)) return Children.map(node, visit);
    if (!isValidElement(node)) return node;
    if (ISSUE_STOP_TYPES.has(node.type)) return node;
    if (isPropsWithChildren(node.props)) {
      const inner = node.props.children;
      if (typeof inner === "string") return cloneElement(node, {}, replaceText(inner));
      if (Array.isArray(inner) || isValidElement(inner)) return cloneElement(node, {}, visit(inner));
    }
    return node;
  };
  return Children.map(children, visit);
}

export function WikiProperties({ markdown }: { markdown: string }) {
  const { t } = useT("engineering");
  const parsed = useMemo(() => parseWikiFrontmatter(markdown), [markdown]);
  const [collapsed, setCollapsed] = useState(false);
  if (!parsed.properties.length) return null;
  return (
    <section className="metadata-container mb-4 border-b pb-2" data-comment-ignore data-wiki-properties>
      <button type="button" className="mb-1 -ml-1 inline-flex items-center gap-1 rounded-sm px-1 py-0.5 text-caption text-muted-foreground hover:bg-muted hover:text-foreground" aria-expanded={!collapsed} onClick={() => setCollapsed((value) => !value)}>
        <ChevronRight className={cn("size-3.5 transition-transform duration-150 motion-reduce:transition-none", !collapsed && "rotate-90")} aria-hidden="true" />
        {t(($) => $.wiki.propertiesTitle)}
      </button>
      <div className="grid transition-[grid-template-rows] duration-200 motion-reduce:transition-none" style={{ gridTemplateRows: collapsed ? "0fr" : "1fr" }}>
        <div className="min-h-0 overflow-hidden">
          {parsed.properties.map((property) => (
            <div key={property.key} className="-mx-1 grid min-h-7 grid-cols-[110px_minmax(0,1fr)] items-center gap-2 rounded-sm px-1 py-0.5 text-caption hover:bg-muted/60" data-wiki-property={property.key}>
              <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground"><List className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{property.key}</span></span>
              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                {property.values.map((value) => property.key === "tags"
                  ? <span key={value} className="rounded-full bg-brand/10 px-1.5 py-0.5 text-micro text-brand">#{value}</span>
                  : property.key === "aliases"
                    ? <span key={value} className="rounded-sm bg-muted px-1.5 py-0.5 text-micro">{value}</span>
                    : <span key={value} className="min-w-0 break-words">{value}</span>)}
              </span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

export function WikiMarkdown(props: WikiMarkdownProps) {
  const body = useMemo(() => props.stripFrontmatter === false ? props.markdown : parseWikiFrontmatter(props.markdown).body, [props.markdown, props.stripFrontmatter]);
  if (rendersAsPlainText(body)) return <pre id={props.sections?.[0] ? `s-${props.sections[0].anchor}` : undefined} className={cn("max-h-[70vh] overflow-auto whitespace-pre-wrap break-words text-caption", props.className)}>{body}</pre>;
  return <RichWikiMarkdown {...props} markdown={body} />;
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
  onNavigate,
  onCreateMissing,
  disableLinkHover = false,
  embedContext,
  currentSectionAnchor,
  headingAccessory,
  className,
}: WikiMarkdownProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const embedDepth = useContext(WikiEmbedDepthContext);
  const hover = useLinkHover(wrapperRef, disableLinkHover);
  const { t } = useT("engineering");
  const cdnDomain = useConfigStore((s) => s.cdnDomain);
  const linkMap = useMemo(() => new Map((links ?? []).map((link) => [normalizeWikiLinkRaw(link.raw), link])), [links]);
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
  const fenceGate = useMemo(() => ({ fences: computeFences(processed), phase: "settled" as const }), [processed]);
  const tableSource = useMemo(() => ({ source: markdown, rendered: processed }), [markdown, processed]);

  // When the caller supplies server-authoritative section anchors, adopt them
  // directly and skip local heading scans. Otherwise derive
  // locally with the shared reference implementation.
  const headingAnchors = useMemo(() => {
    if (sections !== undefined) return sections.map((section) => section.anchor);
    return splitCommentSections(markdown, 0).filter((section) => section.level > 0).map((section) => section.anchor);
  }, [markdown, sections]);

  // Assign IDs during Markdown processing so React can render a heading more than once.
  const rehypePlugins = useMemo<typeof REHYPE_PLUGINS>(
    () => [...WIKI_REHYPE_PLUGINS, [rehypeWikiHeadingAnchors, embedDepth > 0 ? [] : headingAnchors]] as typeof REHYPE_PLUGINS,
    [headingAnchors, embedDepth],
  );
  // Keep component identities stable when a preview arrives, preserving focused links.
  const renderInput = useRef<WikiInlineRenderInput>({
    pageMeta, onNavigate, onCreateMissing, workspaceSlug, statusColorOf, statusIconOf,
  });
  renderInput.current = {
    pageMeta, onNavigate, onCreateMissing, workspaceSlug, statusColorOf, statusIconOf,
  };
  const components = useMemo<Components>(() => {
    const wrap = (Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6") =>
      function WikiMarkdownHeading({ id, children }: ComponentPropsWithoutRef<"h2">) {
        return <Tag id={id} className="scroll-mt-16">
          {withBareIssues(children, mentionedIssueMap, renderInput.current)}
          {id && id === `s-${currentSectionAnchor}` ? headingAccessory : null}
        </Tag>;
      };
    const inline = (Tag: "p" | "li" | "td" | "th") =>
      function WikiMarkdownInline({ children }: { children?: ReactNode }) {
        return <Tag>{withBareIssues(children, mentionedIssueMap, renderInput.current)}</Tag>;
      };
    // The shared map defines a React div renderer; Partial<Components> loses that tag correlation.
    const SharedDiv = COMPONENTS.div as ComponentType<ComponentPropsWithoutRef<"div"> & ExtraProps> | undefined;
    const div = ({ node, children, ...props }: ComponentPropsWithoutRef<"div"> & ExtraProps) => {
      const raw = node?.properties.dataEmbedRaw;
      if (typeof raw === "string") return <WikiEmbed raw={raw} block />;
      const title = node?.properties.dataCalloutTitle;
      if (title === "custom" || title === "default") {
        return <WikiCalloutTitle custom={title === "custom"}>{title === "custom" ? withBareIssues(children, mentionedIssueMap, renderInput.current) : children}</WikiCalloutTitle>;
      }
      return SharedDiv ? <SharedDiv node={node} {...props}>{children}</SharedDiv> : <div {...props}>{children}</div>;
    };
    const span = ({ node, children, ...props }: ComponentPropsWithoutRef<"span"> & ExtraProps) => {
      const raw = node?.properties.dataEmbedRaw;
      if (typeof raw === "string") return <WikiEmbed raw={raw} block={false} />;
      const key = node?.properties.dataWikiLinkRaw;
      if (typeof key === "string") {
        const { pageMeta, onNavigate, onCreateMissing } = renderInput.current;
        return <WikiLinkChip raw={key} link={linkMap.get(key)} meta={pageMeta} onNavigate={onNavigate} onCreateMissing={onCreateMissing} />;
      }
      return <span {...props}>{children}</span>;
    };
    return {
      ...COMPONENTS,
      h1: wrap("h1"), h2: wrap("h2"), h3: wrap("h3"),
      h4: wrap("h4"), h5: wrap("h5"), h6: wrap("h6"),
      p: inline("p"), li: inline("li"), td: inline("td"), th: inline("th"),
      div, span, blockquote: WikiCallout, code: WikiCode, pre: WikiPre,
    };
  }, [linkMap, mentionedIssueMap, currentSectionAnchor, headingAccessory]);

  const embedRuntime = useMemo<WikiEmbedRuntime>(() => ({
    ...embedContext,
    sectionAnchor: currentSectionAnchor,
    links: linkMap,
    onNavigate,
    renderLink: (link, raw) => <WikiLinkChip link={link} raw={raw} meta={pageMeta} onNavigate={onNavigate} onCreateMissing={onCreateMissing} />,
    render: ({ markdown: targetMarkdown, pageSlug, links: targetLinks, mentionedIssues: targetIssues }: WikiEmbedRenderInput) => (
      <WikiMarkdown
        markdown={targetMarkdown}
        links={targetLinks}
        mentionedIssues={targetIssues ?? mentionedIssues}
        workspaceSlug={workspaceSlug}
        statusColorOf={statusColorOf}
        statusIconOf={statusIconOf}
        pageMeta={pageMeta}
        stripFrontmatter={false}
        onNavigate={onNavigate}
        onCreateMissing={onCreateMissing}
        disableLinkHover
        embedContext={embedContext ? { ...embedContext, pageSlug, pageMarkdown: targetMarkdown } : undefined}
      />
    ),
  }), [embedContext, currentSectionAnchor, linkMap, onNavigate, mentionedIssues, workspaceSlug, statusColorOf, statusIconOf, pageMeta, onCreateMissing]);

  if (!markdown.trim()) return null;
  return (
    <div
      ref={wrapperRef}
      className={cn("rich-text-editor readonly text-body leading-7 [&_li]:my-1 [&_p]:my-2 [&_strong]:font-medium", className)}
      data-wiki-markdown
      data-mc="content"
      aria-label={t(($) => $.wiki.bodyLabel)}
    >
      <FenceGateContext.Provider value={fenceGate}>
        <RichTableSourceContext.Provider value={tableSource}>
          <WikiEmbedRuntimeContext.Provider value={embedRuntime}>
            <ReactMarkdown
              remarkPlugins={WIKI_REMARK_PLUGINS}
              rehypePlugins={rehypePlugins}
              urlTransform={markdownUrlTransform}
              components={components}
            >
              {processed}
            </ReactMarkdown>
          </WikiEmbedRuntimeContext.Provider>
        </RichTableSourceContext.Provider>
      </FenceGateContext.Provider>
      {!disableLinkHover ? <LinkHoverCard {...hover} /> : null}
    </div>
  );
}
