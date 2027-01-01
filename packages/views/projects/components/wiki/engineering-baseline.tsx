"use client";

import { C4WikiPage } from "./engineering-baseline-c4-host";
import { ClauseVersions } from "./engineering-baseline-clause-panel";
import { ImpactPreviewDrawer } from "./engineering-impact-preview-drawer";
import { WikiMaintainer } from "./engineering-wiki-maintainer";
import { WikiAgentPanel } from "./engineering-wiki-agent-panel";

// EngineeringBaselineWiki: the three-column baseline wiki shell (OL-1329).
// Left: page tree (engineering-baseline-tree). Center: reader with breadcrumb,
// meta line, WikiMarkdown body, page/section editing, history view, and the
// silent footer (backlinks + related issues). Right: On this page outline.
// Breakpoints are container queries on the shell; under 1024px the side
// columns become overlay drawers with a mask (Esc/mask/navigation close).
// All writes carry base revision numbers taken from the current tree; a 409
// optimistic-lock rejection refetches the tree and surfaces a conflict toast
// (the editor additionally shows the three-path panel).

import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle, ArrowUpDown, BookOpen, ChevronRight, History, Link as LinkIcon, Link2, LoaderCircle, Menu, Network, Pencil, PanelRightClose,
} from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@multica/ui/components/ui/collapsible";
import { copyText } from "@multica/ui/lib/clipboard";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { cn } from "@multica/ui/lib/utils";
import { toast } from "sonner";
import { api, ApiError, errorCode, WikiConflictSchema, type WikiLink, type WikiRelatedIssue, type WikiTreePage, type WikiTreeSection } from "@multica/core/api";
import { issueIdentifierOptions } from "@multica/core/issues/queries";
import { useIssueStatuses } from "@multica/core/issue-statuses/hooks";
import { paths } from "@multica/core/paths";
import {
  projectWikiGraphOptions,
  projectWikiPageOptions,
  projectWikiTreeOptions,
  seedInitialWikiPage,
  WIKI_PAGE_READ_OPTIONS,
} from "@multica/core/projects/queries";
import { buildWikiLinkIndex, extractWikiEmbeds } from "@multica/core/projects/wikilink-resolution";
import { parseWikiFrontmatter } from "@multica/core/projects/wiki-frontmatter";
import {
  useArchiveWikiPage, useCreateWikiPage, useMoveWikiPage, useRenameWikiPage, useRestoreWikiPage,
  useRollbackWikiPage, useWriteWikiPage,
} from "@multica/core/projects/mutations";
import { useSearchStore } from "@multica/core/command-bar";
import { buildActorNameResolver } from "@multica/core/workspace/hooks";
import {
  agentDetailOptions,
  agentListOptions,
  memberListOptions,
} from "@multica/core/workspace/queries";
import { useT } from "../../../i18n";
import { useFormatRelativeDate } from "../labels";
import type { WikiEditorSourceIssue, WikiSaveOutcome } from "./engineering-baseline-editor";
import {
  WikiIssueChip,
  WikiMarkdown,
  WikiPageMetaContext,
  WikiProperties,
  type WikiLinkTarget,
  type WikiMarkdownProps,
} from "./engineering-baseline-markdown";
import { useNavigation } from "../../../navigation";
import { useRegisterCommandBarContext } from "../../../search/register-context";
import { type WikiMoveIntent, WikiTreePanel } from "./engineering-baseline-tree";
import { splitCommentSections } from "@multica/core/projects/queries";
import { useWikiCommentAction, wikiThreadsOptions } from "@multica/core/projects/queries";
import type { WikiCommentAnchor, WikiThread } from "@multica/core/api";
import type { WikiDiscussion } from "./engineering-baseline-comments";
import { IssueMentionCard } from "../../../issues/components/issue-mention-card";
import { plainWikiExcerpt } from "./engineering-baseline-excerpt";
import { WikiIssueButtons, type OpenWikiIssue, type WikiIssueMode, type WikiIssueTarget } from "./engineering-baseline-issue-buttons";
import { wikiAnchorHref } from "./engineering-baseline-issue-links";
import { WikiReadingHighlights } from "./engineering-baseline-reading-highlights";
import { EntityAttachmentsProvider } from "../../../rich-content";
import { HtmlBlockHostActionsProvider } from "../../../editor/html-block-host-actions";
import { AttachmentDownloadProvider } from "../../../editor/attachment-download-context";
import { useLinkHover, LinkHoverCard } from "../../../editor/link-hover-card";

function wikiConflictFromError(cause: unknown) {
  if (!(cause instanceof ApiError) || errorCode(cause) !== "baseline_conflict") return null;
  const parsed = WikiConflictSchema.safeParse(cause.body);
  return parsed.success ? {
    revisionNumber: parsed.data.current.revisionNumber,
    kind: parsed.data.current.kind,
    createdAt: parsed.data.current.createdAt,
    createdByType: parsed.data.current.createdByType,
    createdById: parsed.data.current.createdById,
    changeSummary: parsed.data.current.changeSummary,
  } : null;
}

const WikiObsidianIo = lazy(() => import("./engineering-baseline-obsidian-io"));
const WikiEditor = lazy(() => import("./engineering-baseline-editor").then((module) => ({ default: module.WikiEditor })));
const WikiHistoryView = lazy(() => import("./engineering-baseline-history").then((module) => ({ default: module.WikiHistoryView })));
const WikiCommentsPanel = lazy(() => import("./engineering-baseline-comments").then((module) => ({ default: module.WikiCommentsPanel })));
const WikiIssueDialog = lazy(() => import("./engineering-baseline-issue-actions").then((module) => ({ default: module.WikiIssueDialog })));
const WikiGlobalGraph = lazy(() => import("./engineering-baseline-graph").then((module) => ({ default: module.WikiGlobalGraph })));
const WikiLocalGraph = lazy(() => import("./engineering-baseline-graph").then((module) => ({ default: module.WikiLocalGraph })));

const EMPTY_THREADS: WikiThread[] = [];
const EMPTY_SECTIONS: WikiTreeSection[] = [];
const EMPTY_ISSUES: WikiRelatedIssue[] = [];
const EMPTY_ACTORS: never[] = [];

function useWikiActorName(wsId: string, agentAuthorId: string | null, needAgentList: boolean) {
  const { data: members } = useQuery(memberListOptions(wsId));
  const { data: agents } = useQuery({ ...agentListOptions(wsId), enabled: needAgentList });
  const agentAlreadyCached = Boolean(agentAuthorId && agents?.some((agent) => agent.id === agentAuthorId));
  const { data: singleAgent } = useQuery({
    ...agentDetailOptions(wsId, agentAuthorId ?? ""),
    enabled: Boolean(wsId && agentAuthorId && !needAgentList && !agentAlreadyCached),
  });
  const resolvedAgents = useMemo(() => {
    if (agents && (!singleAgent || agentAlreadyCached)) return agents;
    if (!singleAgent) return EMPTY_ACTORS;
    return agents ? [...agents, singleAgent] : [singleAgent];
  }, [agents, agentAlreadyCached, singleAgent]);
  return useMemo(
    () => buildActorNameResolver({
      members: members ?? EMPTY_ACTORS,
      agents: resolvedAgents,
      squads: EMPTY_ACTORS,
    }),
    [members, resolvedAgents],
  );
}


const FLASH_MS = 1600;

export interface EngineeringBaselineWikiProps {
  workspaceSlug: string;
  workspaceId: string;
  projectId: string;
}

/** First prose paragraph of a section for the comment anchor. */
function firstParagraph(markdown: string): string {
  let inFence = false;
  const lines: string[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed || trimmed.startsWith("#")) {
      if (lines.length) break;
      continue;
    }
    lines.push(trimmed);
  }
  return plainWikiExcerpt(lines.join(" ").slice(0, 4096), 160);
}

type WikiSectionIssueGroup = { threads: WikiThread[]; issueIds: Set<string> };

function groupWikiIssueThreads(threads: readonly WikiThread[]) {
  const groups = new Map<string, WikiSectionIssueGroup>();
  for (const thread of threads) {
    const anchor = thread.location.sectionAnchor;
    if (!anchor || !thread.issueId || !thread.identifier || thread.resolvedAt) continue;
    let group = groups.get(anchor);
    if (!group) groups.set(anchor, group = { threads: [], issueIds: new Set() });
    group.threads.push(thread);
    group.issueIds.add(thread.issueId);
  }
  return groups;
}

function OutlineRail({ sections, threads, contentKey, className }: { sections: readonly { anchor: string; title: string; level: number }[]; threads: WikiThread[]; contentKey: string; className?: string }) {
  const { t } = useT("engineering");
  const issuesBySection = useMemo(() => groupWikiIssueThreads(threads), [threads]);
  const [active, setActive] = useState<string | null>(null);
  useEffect(() => {
    if (!sections.length) return;
    // Observe AFTER the content renders: contentKey (the loaded revision)
    // changes with every reader repaint, so targets are re-queried when the
    // body element is replaced, not only when the section list changes.
    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver === "undefined") return;
    const frame = window.requestAnimationFrame(() => {
      const targets = sections
        .map((section) => document.getElementById(`s-${section.anchor}`))
        .filter((element): element is HTMLElement => element !== null);
      if (!targets.length) return;
      observer = new IntersectionObserver(
        (entries) => {
          const visible = entries.filter((entry) => entry.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
          if (visible[0]?.target.id) setActive(visible[0].target.id.slice(2));
        },
        { rootMargin: "-64px 0px -70% 0px" },
      );
      for (const target of targets) observer.observe(target);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [sections, contentKey]);

  return (
    <nav className={cn("overflow-y-auto p-3", className)} aria-label={t(($) => $.wiki.outlineTitle)} data-wiki-outline>
      {sections.length ? sections.map((section) => (
        <a
          key={section.anchor}
          href={`#s-${section.anchor}`}
          className={cn(
            "flex items-center gap-2 rounded-sm py-1 text-caption text-muted-foreground hover:text-foreground",
            section.level > 2 && "pl-3",
            active === section.anchor && "text-foreground font-medium",
          )}
          onClick={(event) => {
            event.preventDefault();
            document.getElementById(`s-${section.anchor}`)?.scrollIntoView({ behavior: "smooth" });
          }}
        ><span className="min-w-0 flex-1 truncate">{section.title || section.anchor}</span>
          {issuesBySection.has(section.anchor) ? <span className="shrink-0 tabular-nums"
            aria-label={t(($) => $.wikiIssues.count, { count: issuesBySection.get(section.anchor)!.issueIds.size })}>{issuesBySection.get(section.anchor)!.issueIds.size}</span> : null}
        </a>
      )) : <p className="text-caption text-muted-foreground">{t(($) => $.wiki.outlineEmpty)}</p>}
    </nav>
  );
}

function WikiFooterSection({ title, count, className, children }: { title: string; count: number; className?: string; children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(true);
  return (
    <section className={className}>
      <Collapsible open={!collapsed} onOpenChange={(open) => setCollapsed(!open)}>
        <CollapsibleTrigger className="mb-1 -ml-1 inline-flex items-center gap-1 rounded-sm px-1 py-0.5 text-caption text-muted-foreground hover:bg-muted hover:text-foreground" aria-label={`${title} (${count})`}>
          <ChevronRight className={cn("size-3.5 transition-transform duration-150 motion-reduce:transition-none", !collapsed && "rotate-90")} aria-hidden="true" />
          <span>{title}</span><span className="tabular-nums">({count})</span>
        </CollapsibleTrigger>
        <CollapsibleContent>{children}</CollapsibleContent>
      </Collapsible>
    </section>
  );
}

interface WikiSectionBlockProps {
  anchor: string;
  title: string;
  level: number;
  markdown: string;
  revisionNumber: number;
  archived: boolean;
  workspaceSlug: string;
  links: readonly WikiLink[];
  mentionedIssues: readonly WikiRelatedIssue[];
  statusColorOf: (status: string) => string | null | undefined;
  statusIconOf: (status: string) => string | null | undefined;
  onNavigate: (target: WikiLinkTarget) => void;
  onCreateMissing: (title: string) => void;
  onOpenIssue: OpenWikiIssue;
  onOpenThread: (id: string, siblings: string[]) => void;
  onEditSection: (anchor: string, title: string) => void;
  issueGroup?: WikiSectionIssueGroup;
  embedContext?: WikiMarkdownProps["embedContext"];
}

const WikiSectionBlock = memo(function WikiSectionBlock({
  anchor,
  title,
  level,
  markdown,
  revisionNumber,
  archived,
  workspaceSlug,
  links,
  mentionedIssues,
  statusColorOf,
  statusIconOf,
  onNavigate,
  onCreateMissing,
  onOpenIssue,
  onOpenThread,
  onEditSection,
  issueGroup,
  embedContext,
}: WikiSectionBlockProps) {
  const { t } = useT("engineering");
  const sectionList = useMemo<readonly WikiTreeSection[]>(
    () => (level > 0 ? [{ anchor, title, level }] : EMPTY_SECTIONS),
    [anchor, title, level],
  );
  const issueTarget = useMemo<WikiIssueTarget>(
    () => ({
      anchor: {
        kind: "section",
        sectionAnchor: anchor,
        sectionTitle: title,
        exact: firstParagraph(markdown) || plainWikiExcerpt(title, 160),
        prefix: "",
        suffix: "",
        start: undefined,
        revisionNumber,
      },
    }),
    [anchor, title, markdown, revisionNumber],
  );
  const issueCount = issueGroup?.issueIds.size ?? 0;
  const issueCountLabel = t(($) => $.wikiIssues.count, { count: issueCount });
  const headingAccessory = issueCount > 0 ? (
    <button
      type="button"
      data-comment-ignore
      data-wiki-section-issues={anchor}
      // eslint-disable-next-line no-restricted-syntax -- section issue count pill
      className="ml-2 inline-flex h-5 items-center gap-0.5 whitespace-nowrap rounded-full border bg-page-canvas px-1.5 align-middle text-micro font-normal text-muted-foreground tabular-nums transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={issueCountLabel}
      title={issueCountLabel}
      onClick={() => {
        if (!issueGroup) return;
        const primary = issueGroup.threads[0];
        if (primary) onOpenThread(primary.id, issueGroup.threads.map((thread) => thread.id));
      }}
    >
      <Link2 className="size-3 shrink-0" aria-hidden="true" />{issueCount}
    </button>
  ) : null;

  return (
    <div
      data-wiki-comment-section={anchor}
      data-section-title={title}
      className="group/sec relative -mx-2 mt-6 rounded-sm px-2 first:mt-0 hover:bg-muted/20"
    >
      {level > 0 ? (
        <div
          data-comment-ignore
          className="absolute -right-1 top-1.5 z-10 flex items-center gap-1 rounded-sm border bg-page-canvas px-1 text-muted-foreground opacity-0 transition-opacity focus-within:opacity-100 group-hover/sec:opacity-100 [@media(hover:none)]:opacity-100"
        >
          {!archived ? <WikiIssueButtons compact onOpen={onOpenIssue} target={issueTarget} /> : null}
          {!archived && embedContext && <ImpactPreviewDrawer compact projectId={embedContext.projectId}
            request={{ page_slug: embedContext.pageSlug, section: anchor, to_revision: revisionNumber }} />}
          {!archived && embedContext && <WikiAgentPanel compact projectId={embedContext.projectId}
            request={{ page_slug: embedContext.pageSlug, section: anchor, to_revision: revisionNumber }} />}
          <button
            type="button"
            className="px-1 py-0.5 text-micro hover:text-foreground"
            onClick={() => onEditSection(anchor, title)}
            data-wiki-edit-section={anchor}
          >
            {t(($) => $.wiki.editSection)}
          </button>
        </div>
      ) : null}
      <WikiMarkdown
        markdown={markdown}
        sections={sectionList}
        links={links}
        mentionedIssues={mentionedIssues}
        workspaceSlug={workspaceSlug}
        statusColorOf={statusColorOf}
        statusIconOf={statusIconOf}
        stripFrontmatter={false}
        onNavigate={onNavigate}
        onCreateMissing={onCreateMissing}
        embedContext={embedContext}
        currentSectionAnchor={anchor}
        headingAccessory={headingAccessory}
        disableLinkHover
      />
    </div>
  );
});

export function EngineeringBaselineWiki(props: EngineeringBaselineWikiProps) {
  const { t } = useT("engineering");
  const queryClient = useQueryClient();
  const formatRelativeDate = useFormatRelativeDate();
  const wsId = props.workspaceId;
  const { colorOf: statusColorOf, iconOf: statusIconOf } = useIssueStatuses(wsId);
  const navigation = useNavigation();
  const urlHistory = navigation.searchParams.get("history") === "1";
  const rawRevision = navigation.searchParams.get("rev");
  const urlRevision = rawRevision && /^[1-9]\d*$/.test(rawRevision) ? Number(rawRevision) : undefined;
  const urlPage = navigation.searchParams.get("page");
  const graphView = navigation.searchParams.get("view") === "graph";
  const urlPageRef = useRef(urlPage);
  urlPageRef.current = urlPage;

  const treeQuery = useQuery({
    ...projectWikiTreeOptions(wsId, props.projectId, true),
    queryFn: async () => {
      const result = await api.getProjectWikiTree(wsId, props.projectId, {
        sections: true,
        includeInitialPage: true,
        initialPage: urlPageRef.current ?? undefined,
      });
      seedInitialWikiPage(queryClient, wsId, props.projectId, result?.initialPage);
      return result;
    },
    retry: (failureCount, cause) => errorCode(cause) !== "engineering_disabled" && failureCount < 3,
  });
  const pages = useMemo(() => (treeQuery.data?.pages ?? []).filter((page) => page.archivedAt === null), [treeQuery.data]);
  const archived = useMemo(() => (treeQuery.data?.pages ?? []).filter((page) => page.archivedAt !== null), [treeQuery.data]);
  const wikiLinkIndex = useMemo(() => buildWikiLinkIndex((treeQuery.data?.pages ?? []).map((page) => ({
    slug: page.slug,
    title: page.title,
    sections: page.sections,
    aliases: page.aliases,
    archived: page.archivedAt !== null,
  }))), [treeQuery.data?.pages]);

  const [leftOpen, setLeftOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);
  const [obsidianOpen, setObsidianOpen] = useState(false);
  const [issueDialog, setIssueDialog] = useState<{ mode: WikiIssueMode; target: WikiIssueTarget; pageId: string } | null>(null);
  const [discussion, setDiscussion] = useState<WikiDiscussion>({ mode: "outline" });
  const [commentsVisited, setCommentsVisited] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(urlHistory);
  const [renameTargetId, setRenameTargetId] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ scope: "page" | "section"; anchor?: string; title?: string } | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<{ slug: string; anchor?: string; view?: "reader" | "graph" } | null>(null);
  const readerRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const rightPanelRef = useRef<HTMLElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  const [layoutMeasured, setLayoutMeasured] = useState(false);
  const [treeOverlay, setTreeOverlay] = useState(false);
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  useEffect(() => {
    const shell = rightPanelRef.current?.parentElement;
    if (!shell) return;
    if (typeof ResizeObserver === "undefined") {
      setLayoutMeasured(true);
      return;
    }
    const observer = new ResizeObserver(() => {
      setNarrow(shell.clientWidth < 1024);
      setTreeOverlay(shell.clientWidth < (historyOpen ? 1281 : 1024));
      setLayoutMeasured(true);
    });
    observer.observe(shell);
    return () => observer.disconnect();
  }, [historyOpen]);
  useEffect(() => {
    const panel = rightPanelRef.current;
    if (!panel || !rightOpen || !narrow) return;
    const previous = document.activeElement as HTMLElement | null;
    const siblings = [...(panel.parentElement?.children ?? [])].filter((node): node is HTMLElement => node instanceof HTMLElement && (node.tagName === "MAIN" || node.hasAttribute("data-wiki-tree-column")));
    siblings.forEach((node) => { node.inert = true; });
    panel.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const controls = [...panel.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [contenteditable="true"], [tabindex="0"]')].filter((node) => node.getClientRects().length);
      const first = controls[0], last = controls.at(-1);
      if (!first) { event.preventDefault(); return; }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    panel.addEventListener("keydown", trap);
    return () => { siblings.forEach((node) => { node.inert = false; }); panel.removeEventListener("keydown", trap); if (previous?.isConnected) previous.focus(); };
  }, [rightOpen, narrow]);

  const urlSection = navigation.searchParams.get("section");
  const urlThread = navigation.searchParams.get("thread");
  const selected = useMemo(() => {
    if (urlPage) return [...pages, ...archived].find((page) => page.slug === urlPage) ?? null;
    return pages[0] ?? null;
  }, [pages, archived, urlPage]);
  const agentAuthorId = selected?.current?.createdByType === "agent" ? selected.current.createdById : null;
  const getActorName = useWikiActorName(wsId, agentAuthorId, editor !== null);
  const threadQuery = useQuery(wikiThreadsOptions(wsId, props.projectId, selected?.id ?? ""));
  const threads = threadQuery.data?.threads ?? EMPTY_THREADS;
  const hasMarginThreads = threads.some((thread) => !thread.resolvedAt && thread.location.state !== "orphaned");

  const issueAction = useWikiCommentAction(wsId, props.projectId, selected?.id ?? "", selected?.slug ?? "");
  const selectedId = selected?.id;
  const openIssue: OpenWikiIssue = useCallback((mode, target) => {
    if (selectedId) setIssueDialog({ mode, target, pageId: selectedId });
  }, [selectedId]);

  const pageQuery = useQuery({
    ...projectWikiPageOptions(wsId, props.projectId, selected?.slug ?? "", WIKI_PAGE_READ_OPTIONS),
    enabled: !!selected,
  });
  const graphQuery = useQuery({
    ...projectWikiGraphOptions(wsId, props.projectId),
    enabled: graphView || (layoutMeasured && !!selected && !editor && !historyOpen && discussion.mode === "outline" && (!narrow || rightOpen)),
  });

  // Section editor needs its slice; fetch only while that scope is open.
  const sectionQuery = useQuery({
    ...projectWikiPageOptions(wsId, props.projectId, selected?.slug ?? "", { section: editor?.scope === "section" ? editor.anchor : "" }),
    enabled: !!selected && editor?.scope === "section",
  });

  useEffect(() => {
    setEditor(null);
    setLeftOpen(false);
    setRightOpen(!!urlThread);
    setCommentsVisited(!!urlThread);
    setDiscussion(urlThread ? { mode: "thread", id: urlThread } : { mode: "outline" });
  }, [selected?.id, urlThread]);
  useEffect(() => setHistoryOpen(urlHistory), [urlHistory]);

  useEffect(() => { if (editor || historyOpen) { setDiscussion({ mode: "outline" }); setRightOpen(false); } }, [editor, historyOpen]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !issueDialog && (leftOpen || rightOpen || discussion.mode !== "outline")) {
        setDiscussion({ mode: "outline" });
        setLeftOpen(false);
        setRightOpen(false);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [leftOpen, rightOpen, discussion.mode, issueDialog]);

  const flashSection = useCallback((anchor: string) => {
    const element = document.getElementById(`s-${anchor}`);
    if (!element) return false;
    element.scrollIntoView({ behavior: "smooth", block: "start" });
    // Toggle the flash class on the outer section wrapper so [data-wiki-markdown]
    // DOM stays immutable for passage-comment anchor invariants even when memoized.
    const flashTarget = element.closest("[data-wiki-comment-section]") ?? element;
    flashTarget.classList.add("wiki-flash");
    window.setTimeout(() => flashTarget.classList.remove("wiki-flash"), FLASH_MS);
    return true;
  }, []);

  const openDiscussion = useCallback((next: WikiDiscussion) => {
    setDiscussion(next);
    if (next.mode !== "outline") setCommentsVisited(true);
    setRightOpen(true);
    const anchor = next.mode === "thread" ? threads.find((thread) => thread.id === next.id)?.location.sectionAnchor : undefined;
    if (anchor) flashSection(anchor);
  }, [threads, flashSection]);
  const openThread = useCallback((id: string, siblings: string[]) => openDiscussion({ mode: "thread", id, siblings }), [openDiscussion]);
  const composeComment = useCallback((anchor: WikiCommentAnchor) => openDiscussion({ mode: "compose", anchor }), [openDiscussion]);
  // Thread deep links are handled by the range highlighter once the anchor is located.
  const flashedSection = useRef<string | null>(null);
  useEffect(() => {
    if (historyOpen || !urlSection || urlThread || !selectedId) {
      flashedSection.current = null;
      return;
    }
    const target = `${selectedId}:${urlSection}`;
    if (!pageQuery.data || flashedSection.current === target) return;
    const timer = window.setTimeout(() => {
      if (flashSection(urlSection)) flashedSection.current = target;
    }, 300);
    return () => window.clearTimeout(timer);
  }, [historyOpen, selectedId, urlSection, urlThread, pageQuery.data, flashSection]);
  const unlinkIssue = async (id: string) => {
    if (issueAction.isPending) return;
    try {
      const result = await issueAction.mutateAsync({ kind: "bind", id, issueId: null });
      if ("deleted" in result && result.deleted) {
        setDiscussion((current) => current.mode === "thread" && current.id === id ? { mode: "list" } : current);
      }
    } catch {
      toast.error(t(($) => $.wikiIssues.failed));
    }
  };
  const doNavigate = useCallback((slug: string, anchor?: string, view: "reader" | "graph" = "reader") => {
    const params = new URLSearchParams(navigation.searchParams);
    params.set("page", slug);
    params.set("tab", "wiki");
    if (view === "graph") params.set("view", "graph");
    else params.delete("view");
    params.delete("history");
    params.delete("rev");
    params.delete("thread");
    if (anchor) params.set("section", anchor);
    else params.delete("section");
    // Revisiting the current section does not change the URL effect's target.
    if (anchor && slug === selected?.slug && anchor === urlSection && !urlThread && !historyOpen && !graphView) {
      flashSection(anchor);
    }
    const query = params.toString();
    navigation.replace(`${navigation.pathname}${query ? `?${query}` : ""}`);
    setLeftOpen(false);
    setRightOpen(false);
  }, [navigation, selected?.slug, urlSection, urlThread, historyOpen, graphView, flashSection]);
  const changeHistory = useCallback((open: boolean, revision?: number) => {
    setHistoryOpen(open);
    const params = new URLSearchParams(navigation.searchParams);
    params.set("tab", "wiki");
    if (open) params.set("history", "1"); else params.delete("history");
    if (open && revision) params.set("rev", String(revision)); else params.delete("rev");
    navigation.replace(`${navigation.pathname}?${params}`);
  }, [navigation]);

  // Switching pages while a draft is dirty gets the same guard as cancel:
  // confirm, then discard (close the editor) and navigate.
  const navigateToPage = useCallback((slug: string, anchor?: string) => {
    if (editor && editorDirty) {
      setPendingLeave({ slug, anchor });
      return;
    }
    doNavigate(slug, anchor);
  }, [editor, editorDirty, doNavigate]);
  useRegisterCommandBarContext(useMemo(
    () => ({ kind: "wiki", projectId: props.projectId, onJump: navigateToPage }),
    [navigateToPage, props.projectId],
  ));
  const changeView = useCallback((view: "reader" | "graph") => {
    if (view === "graph" && editor && editorDirty && selected) {
      setPendingLeave({ slug: selected.slug, view });
      return;
    }
    if (selected) {
      doNavigate(selected.slug, undefined, view);
      return;
    }
    const params = new URLSearchParams(navigation.searchParams);
    params.set("tab", "wiki");
    if (view === "graph") params.set("view", "graph");
    else params.delete("view");
    params.delete("history");
    params.delete("rev");
    params.delete("thread");
    navigation.replace(`${navigation.pathname}?${params}`);
  }, [doNavigate, editor, editorDirty, navigation, selected]);
  const navigateToPageRef = useRef(navigateToPage);
  navigateToPageRef.current = navigateToPage;
  const onWikiLinkNavigate = useCallback((target: WikiLinkTarget) => {
    if (/^(?:milestone|stage):[1-9]\d*$/.test(target.slug)) {
      navigation.push(paths.workspace(props.workspaceSlug).projectDetail(props.projectId, { tab: "overview", milestone: Number(target.slug.split(":")[1]) }));
      return;
    }
    navigateToPageRef.current(target.slug, target.anchor);
  }, [navigation, props.projectId, props.workspaceSlug]);

  const leaveAndDiscard = useCallback(() => {
    const target = pendingLeave;
    setPendingLeave(null);
    setEditor(null);
    setEditorDirty(false);
    if (target) doNavigate(target.slug, target.anchor, target.view);
  }, [pendingLeave, doNavigate]);

  const createPage = useCreateWikiPage();
  const writePage = useWriteWikiPage();
  const renamePage = useRenameWikiPage();
  const movePage = useMoveWikiPage();
  const archivePage = useArchiveWikiPage();
  const restorePage = useRestoreWikiPage();
  const rollbackPage = useRollbackWikiPage();
  const writingPending = writePage.isPending;

  const handleTreeError = useCallback((cause: unknown, fallbackKey: "treeWriteError" | "archiveError" | "restoreError" | "moveError" | "renameError") => {
    if (errorCode(cause) === "baseline_conflict") {
      toast.error(t(($) => $.wiki.conflictTreeToast, { number: wikiConflictFromError(cause)?.revisionNumber ?? 0 }));
    } else {
      toast.error(t(($) => $.wiki[fallbackKey]));
    }
    void treeQuery.refetch();
  }, [t, treeQuery]);

  const handleCreateBlank = async (parent = "root") => {
    try {
      const result = await createPage.mutateAsync({ projectId: props.projectId, title: t(($) => $.wiki.untitled), parent });
      if (!result) throw new Error("Unconfirmed create response");
      setRenameTargetId(result.page.id);
      navigateToPage(result.page.slug);
    } catch (cause) {
      handleTreeError(cause, "treeWriteError");
    }
  };

  const handleCreateMissing = useCallback(async (title: string) => {
    try {
      const result = await createPage.mutateAsync({ projectId: props.projectId, title });
      if (!result) throw new Error("Unconfirmed create response");
      toast.success(t(($) => $.wiki.linkCreated));
      navigateToPage(result.page.slug);
    } catch (cause) {
      handleTreeError(cause, "treeWriteError");
    }
  }, [createPage, navigateToPage, t, handleTreeError, props.projectId]);

  const handleCreateMissingRef = useRef(handleCreateMissing);
  handleCreateMissingRef.current = handleCreateMissing;
  const onCreateMissing = useCallback((title: string) => {
    void handleCreateMissingRef.current(title);
  }, []);
  const onEditSection = useCallback((anchor: string, title: string) => {
    setEditor({ scope: "section", anchor, title });
  }, []);

  const handleRename = async (page: WikiTreePage, title: string) => {
    try {
      await renamePage.mutateAsync({ projectId: props.projectId, page: page.slug, baseRevisionNumber: page.currentRevisionNumber, title });
    } catch (cause) {
      handleTreeError(cause, "renameError");
    } finally {
      // Clear the auto-rename target so the effect cannot reopen the input.
      setRenameTargetId(null);
    }
  };

  const handleMove = async (intent: WikiMoveIntent) => {
    try {
      await movePage.mutateAsync({
        projectId: props.projectId,
        page: intent.page.slug,
        baseRevisionNumber: intent.page.currentRevisionNumber,
        parent: intent.parent ?? "root",
        after: intent.after,
      });
    } catch (cause) {
      handleTreeError(cause, "moveError");
    }
  };

  const handleArchive = async (page: WikiTreePage, recursive: boolean) => {
    try {
      const result = await archivePage.mutateAsync({ projectId: props.projectId, page: page.slug, baseRevisionNumber: page.currentRevisionNumber, recursive });
      if (!result) throw new Error("Unconfirmed archive response");
      const archivedRevision = result.pages[0]?.page.currentRevisionNumber ?? page.currentRevisionNumber + 1;
      const wasSelected = selected?.id === page.id;
      toast(t(($) => $.wiki.deleteDone, { title: page.title }), {
        duration: 7000,
        action: {
          label: t(($) => $.wiki.deleteUndo),
          onClick: () => {
            void restorePage.mutateAsync({ projectId: props.projectId, page: page.slug, baseRevisionNumber: archivedRevision, recursive })
              .catch((cause) => handleTreeError(cause, "restoreError"));
          },
        },
      });
      if (wasSelected) {
        const parentId = page.parentId;
        const fallback = pages.find((item) => item.id === parentId) ?? pages.find((item) => item.id !== page.id);
        if (fallback) navigateToPage(fallback.slug);
        setHistoryOpen(false);
        setEditor(null);
      }
    } catch (cause) {
      handleTreeError(cause, "archiveError");
    }
  };

  const handleRestore = async (page: WikiTreePage) => {
    try {
      await restorePage.mutateAsync({ projectId: props.projectId, page: page.slug, baseRevisionNumber: page.currentRevisionNumber });
      toast.success(t(($) => $.wiki.restoreDone, { title: page.title }));
    } catch (cause) {
      handleTreeError(cause, "restoreError");
    }
  };

  const resolveIssueId = async (identifier: string): Promise<string | undefined> => {
    if (!/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(identifier)) return undefined;
    const issue = await queryClient.fetchQuery({ ...issueIdentifierOptions(wsId, identifier.toUpperCase()), staleTime: 60_000 });
    return issue?.id;
  };

  const handleSave = async (input: { markdown: string; draftClauseKeys?: string[]; editKindHint?: string; changeSummary: string; sourceIssue: WikiEditorSourceIssue; baseRevisionNumber: number }): Promise<WikiSaveOutcome> => {
    if (!selected) return { status: "error" };
    try {
      // The server writes `source_issue_id` on EVERY save (absent → NULL), so
      // an untouched binding is re-sent verbatim and a cleared one is sent as
      // null — a body-only edit can no longer drop the page's source issue.
      let sourceIssueId: string | null = null;
      const currentBinding = editor?.scope === "section"
        ? sectionQuery.data?.revision.sourceIssueId ?? null
        : read?.revision.sourceIssueId ?? null;
      if (input.sourceIssue.action === "keep") {
        sourceIssueId = currentBinding;
      } else if (input.sourceIssue.action === "set") {
        sourceIssueId = await resolveIssueId(input.sourceIssue.identifier) ?? null;
        if (!sourceIssueId) {
          toast.error(t(($) => $.wiki.editorIssueInvalid, { issue: input.sourceIssue.identifier }));
          return { status: "error" };
        }
      }
      await writePage.mutateAsync({
        projectId: props.projectId,
        page: selected.slug,
        baseRevisionNumber: input.baseRevisionNumber,
        draftClauseKeys: input.draftClauseKeys,
        editKindHint: input.editKindHint,
        ...(editor?.scope === "section"
          ? { section: editor.anchor, contentMarkdown: input.markdown }
          : { contentMarkdown: input.markdown }),
        changeSummary: input.changeSummary,
        sourceIssueId,
      });
      toast.success(t(($) => $.wiki.savePublished, { number: input.baseRevisionNumber + 1 }));
      setEditor(null);
      return { status: "saved" };
    } catch (cause) {
      const conflict = wikiConflictFromError(cause);
      if (conflict) return { status: "conflict", conflict };
      toast.error(t(($) => $.wiki.saveError));
      void treeQuery.refetch();
      return { status: "error" };
    }
  };

  const fetchCurrentContent = async (): Promise<string | null> => {
    if (!selected) return null;
    try {
      const read = await api.getProjectWikiPage(wsId, props.projectId, selected.slug, editor?.scope === "section" ? { section: editor.anchor } : {});
      if (!read) return null;
      if (editor?.scope === "section") return read.sections[0]?.contentMarkdown ?? null;
      return read.contentMarkdown;
    } catch {
      return null;
    }
  };

  const breadcrumb = useMemo(() => {
    if (!selected) return [];
    const chain: WikiTreePage[] = [];
    const byId = new Map(pages.map((page) => [page.id, page]));
    let cursor: WikiTreePage | undefined = selected;
    while (cursor) {
      chain.unshift(cursor);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    return chain;
  }, [pages, selected]);
  const breadcrumbLinks = historyOpen ? breadcrumb : breadcrumb.slice(0, -1);

  const read = pageQuery.data;
  const editing = !!editor;
  // Mount ONE LinkHoverCard on the outer article rather than one per section.
  const linkHover = useLinkHover(articleRef, editing || historyOpen || !read);
  const sourceIssueId = selected?.current?.sourceIssueId;
  const sourceIssueSummary = useMemo(() => {
    if (!sourceIssueId || !read) return undefined;
    return read.relatedIssues.find((issue) => issue.id === sourceIssueId)
      ?? read.mentionedIssues?.find((issue) => issue.id === sourceIssueId);
  }, [read, sourceIssueId]);

  const pageMetaMap = useMemo(() => {
    const byId = new Map(pages.map((page) => [page.id, page]));
    const entries = pages.map((page) => {
      const chain: string[] = [];
      let cursor: WikiTreePage | undefined = page;
      while (cursor) {
        chain.unshift(cursor.title);
        cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
      }
      const snippet = page.excerpt;
      return [page.slug, {
        title: page.title,
        path: chain.join(" / "),
        version: page.current?.number ?? page.currentRevisionNumber,
        updatedAt: formatRelativeDate(page.updatedAt),
        ...(snippet ? { snippet } : {}),
      }] as const;
    });
    return new Map(entries);
  }, [pages, formatRelativeDate]);

  const selectedSections = selected?.sections;
  const readBody = useMemo(
    () => read?.contentMarkdown ? parseWikiFrontmatter(read.contentMarkdown).body : "",
    [read?.contentMarkdown],
  );
  const embedContext = useMemo<WikiMarkdownProps["embedContext"]>(() => {
    if (!read?.contentMarkdown || !selected) return undefined;
    const links = new Map(read.links.map((link) => [link.raw, link]));
    const autoTargets = new Set<string>();
    for (const raw of extractWikiEmbeds(read.contentMarkdown)) {
      const link = links.get(raw);
      if (link?.kind !== "page" || link.state !== "resolved" || !link.targetSlug || link.targetSlug === selected.slug) continue;
      autoTargets.add(link.targetSlug);
      if (autoTargets.size >= 10) break;
    }
    return { workspaceId: wsId, projectId: props.projectId, pageSlug: selected.slug, pageMarkdown: read.contentMarkdown, autoTargets };
  }, [read?.contentMarkdown, read?.links, selected, wsId, props.projectId]);
  const sectionSegments = useMemo(() => {
    if (!read?.contentMarkdown?.trim() || !selectedSections) return null;
    const unmatched = [...selectedSections];
    return splitCommentSections(read.contentMarkdown).map((segment) => {
      const index = unmatched.findIndex((section) => section.title === segment.title && section.level === segment.level);
      const serverSection = index >= 0 ? unmatched.splice(index, 1)[0] : undefined;
      return serverSection ? { ...segment, anchor: serverSection.anchor } : segment;
    });
  }, [read?.contentMarkdown, selectedSections]);

  const issueThreadsBySection = useMemo(() => groupWikiIssueThreads(threads), [threads]);
  const backlinkGroups = useMemo(() => {
    const groups = new Map<string, { slug: string; title: string; snippet: string; sourceAnchor: string; count: number }>();
    for (const backlink of read?.backlinks ?? []) {
      const existing = groups.get(backlink.slug);
      if (existing) {
        existing.count++;
        if (!existing.sourceAnchor) existing.sourceAnchor = backlink.sourceAnchor;
      } else {
        groups.set(backlink.slug, { slug: backlink.slug, title: backlink.title, snippet: backlink.snippet, sourceAnchor: backlink.sourceAnchor, count: 1 });
      }
    }
    return [...groups.values()];
  }, [read?.backlinks]);

  const sectionReader = useMemo(() => {
    if (!sectionSegments || !read || !selected) return null;
    const archivedFlag = !!selected.archivedAt;
    const mentionedIssues = read.mentionedIssues ?? EMPTY_ISSUES;
    return sectionSegments.map((segment) => (
      <WikiSectionBlock
        key={segment.anchor}
        anchor={segment.anchor}
        title={segment.title}
        level={segment.level}
        markdown={segment.markdown}
        revisionNumber={read.revision.revisionNumber}
        archived={archivedFlag}
        workspaceSlug={props.workspaceSlug}
        links={read.links}
        mentionedIssues={mentionedIssues}
        statusColorOf={statusColorOf}
        statusIconOf={statusIconOf}
        onNavigate={onWikiLinkNavigate}
        onCreateMissing={onCreateMissing}
        onOpenIssue={openIssue}
        onOpenThread={openThread}
        onEditSection={onEditSection}
        issueGroup={issueThreadsBySection.get(segment.anchor)}
        embedContext={embedContext}
      />
    ));
  }, [
    sectionSegments,
    read,
    selected,
    props.workspaceSlug,
    statusColorOf,
    statusIconOf,
    onWikiLinkNavigate,
    onCreateMissing,
    openIssue,
    openThread,
    onEditSection,
    issueThreadsBySection,
    embedContext,
  ]);

  const suggestPages = useMemo(() => pages.map((page) => ({ slug: page.slug, title: page.title })), [pages]);

  // Refetch before editing so the editor's body and base revision both come
  // from the SAME fresh read — a realtime invalidation can never leave a v6
  // body next to a "基于 v7" footer.
  const openPageEditor = useCallback(async () => {
    await pageQuery.refetch();
    setEditor({ scope: "page" });
  }, [pageQuery]);

  const handleCopyPageLink = useCallback(async () => {
    if (!selected) return;
    const href = wikiAnchorHref(
      paths.workspace(props.workspaceSlug).projectDetail(props.projectId),
      selected.slug,
    );
    const copied = await copyText(navigation.getShareableUrl(href));
    if (copied) toast.success(t(($) => $.wiki.linkCopied));
    else toast.error(t(($) => $.wiki.linkCopyFailed));
  }, [selected, props.workspaceSlug, props.projectId, navigation, t]);

  const maskOpen = (!treeCollapsed && leftOpen) || (rightOpen && !historyOpen);

  // The wiki has no comment composer under the article, so a canvas
  // "copy as instruction" action lands in the system clipboard here instead of
  // growing a wiki-only branch inside the shared editor surface.
  const canvasHostActions = useMemo(() => ({
    fillComment: async (content: string) => {
      const copied = await copyText(content);
      if (copied) toast.success(t(($) => $.wiki.canvasInstructionCopied));
      else toast.error(t(($) => $.wiki.canvasInstructionCopyFailed));
      return copied;
    },
  }), [t]);

  return (
    <EntityAttachmentsProvider attachments={read?.attachments} phase="settled">
    <AttachmentDownloadProvider attachments={read?.attachments}>
    <HtmlBlockHostActionsProvider value={canvasHostActions}>
    <WikiPageMetaContext.Provider value={pageMetaMap}>
    {obsidianOpen ? (
      <Suspense fallback={null}>
        <WikiObsidianIo workspaceId={wsId} projectId={props.projectId} onDismiss={() => setObsidianOpen(false)} />
      </Suspense>
    ) : null}
    {selected && read && issueDialog?.pageId === selected.id ? (
      <Suspense fallback={null}>
        <WikiIssueDialog
          mode={issueDialog.mode} target={issueDialog.target} workspaceId={wsId} projectId={props.projectId}
          pageId={selected.id} pageSlug={selected.slug} pageTitle={selected.title}
          quote={issueDialog.target.anchor.exact || issueDialog.target.anchor.sectionTitle}
          onClose={() => setIssueDialog(null)} onBound={(thread) => openThread(thread.id, [thread.id])} />
      </Suspense>
    ) : null}
    <div className="relative flex h-full min-h-0 min-w-0 overflow-hidden bg-page-canvas @container" data-wiki-shell>
      {/* Left column: static while reading on desktop; history uses an overlay through 1280px. */}
      <aside
        className={cn(
          historyOpen
            ? "fixed inset-y-0 left-0 z-40 w-[min(320px,88%)] shrink-0 -translate-x-full border-r bg-page-canvas transition-transform duration-200 @[1281px]:static @[1281px]:z-auto @[1281px]:w-[248px] @[1281px]:translate-x-0 @[1281px]:transition-none"
            : "fixed inset-y-0 left-0 z-40 w-[min(320px,88%)] shrink-0 -translate-x-full border-r bg-page-canvas transition-transform duration-200 @[1024px]:static @[1024px]:z-auto @[1024px]:w-[248px] @[1024px]:translate-x-0 @[1024px]:transition-none",
          leftOpen && "translate-x-0",
          treeCollapsed && "hidden",
        )}
        data-wiki-tree-column
        aria-label={t(($) => $.wiki.treeLabel)}
      >
        <WikiTreePanel
          wsId={wsId}
          projectId={props.projectId}
          pages={pages}
          archived={archived}
          selectedId={selected?.id ?? null}
          loading={treeQuery.isLoading}
          error={treeQuery.isError && errorCode(treeQuery.error) !== "engineering_disabled"}
          renameTargetId={renameTargetId}
          onRenameEnd={() => setRenameTargetId(null)}
          onRetry={() => void treeQuery.refetch()}
          onSelect={(page) => navigateToPage(page.slug)}
          onCreateChild={(page) => void handleCreateBlank(page.slug)}
          onCreateRootPage={() => void handleCreateBlank()}
          onRename={(page, title) => void handleRename(page, title)}
          onMove={(intent) => void handleMove(intent)}
          onArchive={(page, recursive) => void handleArchive(page, recursive)}
          onRestore={(page) => void handleRestore(page)}
          onImport={() => setObsidianOpen(true)}
          creating={createPage.isPending}
        />
      </aside>
      {maskOpen ? <div className={cn("absolute inset-0 z-30 bg-foreground/30", historyOpen ? "@[1281px]:hidden" : "@[1024px]:hidden")} onClick={() => { setLeftOpen(false); setRightOpen(false); setDiscussion({ mode: "outline" }); }} data-wiki-drawer-mask /> : null}

      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex h-[38px] shrink-0 items-center gap-1.5 border-b px-3">
          <button type="button" className="grid size-7 shrink-0 place-items-center rounded-sm text-muted-foreground hover:text-foreground" aria-label={t(($) => treeOverlay || treeCollapsed ? $.wiki.openTreeDrawer : $.wiki.treeCollapse)} aria-expanded={!treeCollapsed} onClick={() => { if (treeOverlay) { setTreeCollapsed(false); setLeftOpen(true); } else setTreeCollapsed((value) => !value); }}><Menu className="size-4" aria-hidden="true" /></button>
          {!graphView && selected && breadcrumbLinks.length > 0 ? (
            <nav
              aria-label={t(($) => $.wiki.breadcrumbLabel)}
              className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto text-caption text-muted-foreground"
            >
              {breadcrumbLinks.map((page) => (
                <Fragment key={page.id}>
                  <button
                    type="button"
                    className="max-w-max basis-6 grow shrink-0 truncate hover:text-foreground"
                    onClick={() => navigateToPage(page.slug)}
                  >
                    {page.title || t(($) => $.wiki.untitled)}
                  </button>
                  <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
                </Fragment>
              ))}
              <span className="max-w-max basis-6 grow shrink-0 truncate font-medium text-foreground" aria-current="page">
                {historyOpen ? t(($) => $.wiki.historyTabTitle) : selected.title || t(($) => $.wiki.untitled)}
              </span>
            </nav>
          ) : null}
          <div className="ml-auto flex shrink-0 rounded-sm bg-muted p-0.5" role="group" aria-label={t(($) => $.wiki.graph.viewLabel)}>
            <button type="button" aria-pressed={!graphView} className={cn("flex h-6 items-center gap-1 rounded-xs px-1.5 text-micro", !graphView ? "bg-background text-foreground shadow-surface" : "text-muted-foreground")} onClick={() => changeView("reader")} data-wiki-reader-view><BookOpen className="size-3.5" aria-hidden="true" /><span className="hidden @[520px]:inline">{t(($) => $.wiki.graph.readerView)}</span></button>
            <button type="button" aria-pressed={graphView} className={cn("flex h-6 items-center gap-1 rounded-xs px-1.5 text-micro", graphView ? "bg-background text-foreground shadow-surface" : "text-muted-foreground")} onClick={() => changeView("graph")} data-wiki-global-view><Network className="size-3.5" aria-hidden="true" /><span className="hidden @[520px]:inline">{t(($) => $.wiki.graph.graphView)}</span></button>
          </div>
          {!graphView ? <button type="button" className="hidden size-7 place-items-center rounded-sm text-muted-foreground hover:text-foreground @[520px]:grid" aria-label={t(($) => $.wiki.searchPlaceholder)} onClick={() => useSearchStore.getState().setOpen(true)}><span className="text-caption">{t(($) => $.wiki.searchShortcut)}</span></button> : null}
          {!editor && !historyOpen ? (
            <Button type="button" variant="ghost" size="icon-sm"
              aria-label={t(($) => $.wiki.obsidian.title)} title={t(($) => $.wiki.obsidian.title)} onClick={() => setObsidianOpen(true)}>
              <ArrowUpDown className="size-4" aria-hidden="true" />
            </Button>
          ) : null}
          {selected && !editor && !historyOpen && !graphView ? <>
            <Button type="button" variant="ghost" size="icon-sm" title={t(($) => $.wiki.copyLink)} aria-label={t(($) => $.wiki.copyLink)} onClick={() => void handleCopyPageLink()} data-wiki-copy-link><LinkIcon className="size-4" aria-hidden="true" /></Button>
            <Button type="button" variant="ghost" size="icon-sm" aria-label={t(($) => $.wiki.historyOpen)} onClick={() => changeHistory(true)} data-wiki-open-history><History className="size-4" aria-hidden="true" /></Button>
            <Button type="button" size="sm" onClick={() => void openPageEditor()} data-testid="wiki-edit-page"><Pencil className="size-3.5" aria-hidden="true" /><span className="hidden @[520px]:inline">{t(($) => $.wiki.editPage)}</span></Button>
          </> : null}
          {!historyOpen && !graphView ? <button type="button" className="grid size-7 place-items-center rounded-sm text-muted-foreground hover:text-foreground @[1024px]:hidden" aria-label={t(($) => $.wiki.openOutlineDrawer)} onClick={() => setRightOpen(true)}><PanelRightClose className="size-4" aria-hidden="true" /></button> : null}
        </div>

        <WikiMaintainer>
          <WikiAgentPanel projectId={props.projectId} projectTitle={t(($) => $.views.wiki)}
            request={!graphView && !historyOpen && selected && !selected.archivedAt && read ? { page_slug: selected.slug, to_revision: read.revision.revisionNumber } : undefined} />
        </WikiMaintainer>
        <div className={cn("relative min-h-0 flex-1", graphView ? "overflow-hidden" : "overflow-y-auto")} ref={readerRef} data-wiki-reader>
          {graphView ? (
            <Suspense fallback={<div className="grid h-full place-items-center"><LoaderCircle className="size-5 animate-spin motion-reduce:animate-none text-muted-foreground" /></div>}>
              <WikiGlobalGraph graph={graphQuery.data ?? null} loading={graphQuery.isLoading} error={graphQuery.isError || graphQuery.data === null} currentSlug={selected?.slug ?? null} onRetry={() => void graphQuery.refetch()} onNavigate={navigateToPage} />
            </Suspense>
          ) : historyOpen && selected ? (
            <Suspense fallback={<div className="space-y-3 p-6"><Skeleton className="h-8 w-1/3" /><Skeleton className="h-64 w-full" /></div>}>
              <WikiHistoryView
                wsId={wsId}
                projectId={props.projectId}
                page={selected!}
                linkIndex={wikiLinkIndex}
                onNavigate={onWikiLinkNavigate}
                saving={rollbackPage.isPending}
                onRollback={async ({ revisionNumber, baseRevisionNumber, contentOnly }) => {
                  try {
                    await rollbackPage.mutateAsync({ projectId: props.projectId, page: selected.slug, revisionNumber, baseRevisionNumber, contentOnly });
                    void treeQuery.refetch();
                    return true;
                  } catch (cause) {
                    handleTreeError(cause, "treeWriteError");
                    return false;
                  }
                }}
                revision={urlRevision}
                section={urlRevision ? urlSection : null}
                onLocateSection={flashSection}
                onRevisionChange={(revision) => changeHistory(true, revision)}
                onBack={() => changeHistory(false)}
              />
            </Suspense>
          ) : !selected ? (
            treeQuery.isLoading ? <div className="space-y-3 p-6"><Skeleton className="h-8 w-2/3" /><Skeleton className="h-40 w-full" /></div>
              : treeQuery.isError && errorCode(treeQuery.error) !== "engineering_disabled" ? (
                <div className="p-6 text-caption text-destructive" data-wiki-load-error>
                  <p className="flex items-center gap-1.5"><AlertCircle className="size-4" aria-hidden="true" />{t(($) => $.wiki.treeLoadError)}</p>
                  <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void treeQuery.refetch()}>{t(($) => $.actions.retry)}</Button>
                </div>
              ) : urlPage ? <div className="p-6 text-body text-muted-foreground" data-wiki-unavailable>{t(($) => $.wiki.pageUnavailable)}</div> : null
          ) : (
            <article ref={articleRef} className={cn(
              "mx-auto w-full py-6 pl-[28px] @[700px]:pl-[40px] @[1024px]:pl-[56px]",
              !editor && hasMarginThreads
                ? "max-w-[812px] pr-[52px] @[760px]:max-w-[920px] @[760px]:pr-[164px]"
                : "max-w-[812px] pr-[28px] @[700px]:pr-[40px] @[1024px]:pr-[56px]",
            )}>
              <h1 className="mb-1 text-h2 font-semibold" data-wiki-page-title>{selected.title || t(($) => $.wiki.untitled)}</h1>
              <p className="mb-4 flex flex-wrap items-center gap-x-1 text-caption text-muted-foreground" data-wiki-page-meta>
                {selected.current ? (
                  <>
                    <span>{t(($) => $.wiki.metaUpdatedBy, {
                      name: `${getActorName(selected.current.createdByType, selected.current.createdById)}${selected.current.createdByType === "agent" ? t(($) => $.wiki.actorAgentBadge) : ""}`,
                    })}</span>
                    <span>· <time dateTime={selected.current.createdAt}>{formatRelativeDate(selected.current.createdAt)}</time></span>
                    {selected.current.sourceIssueId ? (
                      <>
                        <span>·</span>
                        <span>{t(($) => $.wiki.metaSourceIssue)}</span>
                        {sourceIssueSummary ? (
                          <WikiIssueChip
                            issue={sourceIssueSummary}
                            workspaceSlug={props.workspaceSlug}
                            statusColorOf={statusColorOf}
                            statusIconOf={statusIconOf}
                          />
                        ) : !pageQuery.isLoading ? (
                          <IssueMentionCard issueId={selected.current.sourceIssueId} />
                        ) : null}
                      </>
                    ) : null}
                    <span>·</span>
                    <button type="button" className="underline-offset-2 hover:underline" onClick={() => changeHistory(true)} data-wiki-history-button>
                      {t(($) => $.wiki.historyVersions, { count: selected.revisionCount })}
                    </button>
                  </>
                ) : null}
              </p>
              {!editing && read ? <ClauseVersions wsId={wsId} projectId={props.projectId} page={selected.slug} /> : null}
              {!editing && read?.contentMarkdown ? <WikiProperties markdown={read.contentMarkdown} /> : null}

              {editing ? (
                <Suspense fallback={<div className="space-y-2"><Skeleton className="h-40 w-full" /></div>}>
                  {editor.scope === "section" ? (
                    sectionQuery.isLoading || !sectionQuery.data?.sections[0] ? <div className="space-y-2"><Skeleton className="h-40 w-full" /></div> : (
                      <WikiEditor
                        projectId={props.projectId}
                        scope="section"
                        sectionAnchor={editor.anchor}
                        pageMarkdown={read?.revision.revisionNumber === sectionQuery.data.revision.revisionNumber ? read.contentMarkdown : undefined}
                        sectionTitle={editor.title ?? sectionQuery.data.sections[0]!.title}
                        baseRevisionNumber={sectionQuery.data.revision.revisionNumber}
                        latestRevisionNumber={sectionQuery.data.revision.revisionNumber}
                        initialMarkdown={sectionQuery.data.sections[0]!.contentMarkdown}
                        initialSourceIssueId={sectionQuery.data.revision.sourceIssueId}
                        suggestPages={suggestPages}
                        pageId={selected.id}
                        onAttachmentUploaded={() => void pageQuery.refetch()}
                        saving={writingPending}
                        actorName={getActorName}
                        onSave={handleSave}
                        onDirtyChange={setEditorDirty}
                        fetchCurrentContent={fetchCurrentContent}
                        linkIndex={wikiLinkIndex}
                        pageSlug={selected.slug}
                        onNavigate={onWikiLinkNavigate}
                        onCancel={() => setEditor(null)}
                      />
                    )
                  ) : (
                    // Base and body come from the SAME page read; the editor
                    // mounts only once that read has resolved (never from "").
                    !read ? <div className="space-y-2"><Skeleton className="h-40 w-full" /></div> : (
                      <WikiEditor
                        projectId={props.projectId}
                        scope="page"
                        baseRevisionNumber={read.revision.revisionNumber}
                        latestRevisionNumber={read.revision.revisionNumber}
                        initialMarkdown={read.contentMarkdown ?? ""}
                        initialSourceIssueId={read.revision.sourceIssueId}
                        suggestPages={suggestPages}
                        pageId={selected.id}
                        onAttachmentUploaded={() => void pageQuery.refetch()}
                        saving={writingPending}
                        actorName={getActorName}
                        onSave={handleSave}
                        onDirtyChange={setEditorDirty}
                        fetchCurrentContent={fetchCurrentContent}
                        linkIndex={wikiLinkIndex}
                        pageSlug={selected.slug}
                        onNavigate={onWikiLinkNavigate}
                        onCancel={() => setEditor(null)}
                      />
                    )
                  )}
                </Suspense>
              ) : pageQuery.isLoading ? <div className="space-y-2"><Skeleton className="h-6 w-1/2" /><Skeleton className="h-40 w-full" /></div>
                : pageQuery.isError ? <p className="text-caption text-destructive">{t(($) => $.wiki.pageLoadError)}</p>
                : readBody.trim() && read ? <C4WikiPage.Provider value={{ wsId, projectId: props.projectId, page: selected.id, revision: read.revision.revisionNumber }}>{sectionReader}</C4WikiPage.Provider>
                : (
                  <div className="rounded-md border border-dashed p-8 text-center">
                    <p className="text-body text-muted-foreground">{t(($) => $.wiki.pageEmpty)}</p>
                    <Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => void openPageEditor()}>{t(($) => $.wiki.pageStartWriting)}</Button>
                  </div>
                )}

              {!editing && read ? (
                <footer className="mt-8 border-t pt-3 text-caption" data-wiki-page-footer>
                  {!read.backlinks.length && !read.relatedIssues.length && !read.restrictedCount ? <p className="text-faint-foreground">{t(($) => $.wiki.footerEmpty)}</p> : null}
                  {backlinkGroups.length ? <WikiFooterSection key={`backlinks-${selected.id}`} title={t(($) => $.wiki.backlinksTitle)} count={backlinkGroups.length} className="mb-4"><div className="grid gap-2">{backlinkGroups.map((group) => <button key={group.slug} type="button" data-wiki-backlink={group.slug} className="rounded-md border p-2 text-left hover:bg-muted/50" onClick={() => navigateToPage(group.slug, group.sourceAnchor || undefined)}><span className="flex items-center gap-1.5 font-medium"><span>{group.title || group.slug}</span>{group.count > 1 ? <span className="text-micro font-normal text-muted-foreground tabular-nums">×{group.count}</span> : null}</span>{group.snippet ? <span className="mt-0.5 block truncate text-muted-foreground">{plainWikiExcerpt(group.snippet)}</span> : null}</button>)}</div></WikiFooterSection> : null}
                  {!pageQuery.isFetching && !pageQuery.isError && read.relatedIssues.length > 0 && (
                    <WikiFooterSection key={`issues-${selected.id}`} title={t(($) => $.wiki.relatedIssuesTitle)} count={read.relatedIssues.length}>
                      <div className="flex flex-wrap gap-2">{read.relatedIssues.map((issue) => (
                        <span key={issue.id} className="inline-flex flex-wrap items-center gap-1">
                          <WikiIssueChip issue={issue} workspaceSlug={props.workspaceSlug} statusColorOf={statusColorOf} statusIconOf={statusIconOf} />
                          {issue.origins?.map(origin => <span key={origin} className="text-micro text-muted-foreground">{t(($) => $.traceability[origin])}</span>)}
                        </span>
                      ))}</div>
                    </WikiFooterSection>
                  )}
                  {read.restrictedCount ? <span className="text-muted-foreground">{t(($) => $.reviews.hidden, { count: read.restrictedCount })}</span> : null}
                </footer>
              ) : null}
            </article>
          )}
          {!graphView && !editor && !historyOpen && read ? <LinkHoverCard {...linkHover} /> : null}
          {!graphView && !editor && !historyOpen && read ? <WikiReadingHighlights readerRef={readerRef} threads={threads} contentKey={read.revision.id} revisionNumber={read.revision.revisionNumber} activeThreadId={discussion.mode === "thread" ? discussion.id : undefined} pendingAnchor={discussion.mode === "compose" ? discussion.anchor : undefined} onThread={openThread} onCompose={composeComment} projectId={props.projectId} deepLinkedThreadId={urlThread ?? undefined} onIssue={selected?.archivedAt ? undefined : openIssue} /> : null}
        </div>
      </main>

      {/* Right column: segmented outline/comments rail; history gives the Diff its width. */}
      <aside
        className={cn(
          "absolute inset-y-0 right-0 z-40 w-[min(320px,88%)] shrink-0 translate-x-full border-l bg-page-canvas transition-transform duration-200 @[1024px]:static @[1024px]:z-auto @[1024px]:w-60 @[1024px]:translate-x-0 @[1024px]:transition-none @[1200px]:w-[276px]",
          !historyOpen && "flex flex-col",
          rightOpen && "translate-x-0",
          (historyOpen || graphView) && "hidden",
        )}
        ref={rightPanelRef}
        tabIndex={-1}
        role={narrow && rightOpen && !historyOpen ? "dialog" : undefined}
        aria-modal={narrow && rightOpen && !historyOpen ? true : undefined}
        aria-label={t(($) => $.views.wiki)}
        data-wiki-outline-column
      >
        <div className="flex h-[38px] shrink-0 items-stretch gap-4 border-b px-3" role="tablist" aria-label={t(($) => $.views.wiki)}>
          <button type="button" role="tab" aria-selected={discussion.mode === "outline"} className={cn("border-b text-caption", discussion.mode === "outline" ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground")} onClick={() => { setDiscussion({ mode: "outline" }); setRightOpen(true); }}>{t(($) => $.wiki.outlineTab)}</button>
          <button type="button" role="tab" aria-selected={discussion.mode !== "outline"} className={cn("border-b text-caption", discussion.mode !== "outline" ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground")} onClick={() => openDiscussion({ mode: "list" })} data-wiki-open-comments>{t(($) => $.wiki.commentsTab, { count: threads.length })}</button>
        </div>
        <div className={cn("flex min-h-0 flex-1 flex-col", discussion.mode !== "outline" && "hidden")}>
          {layoutMeasured && selected && !editor && !graphView && !historyOpen && discussion.mode === "outline" && (!narrow || rightOpen) ? (
            <Suspense fallback={<div className="h-[258px] shrink-0 border-b p-3"><Skeleton className="h-full w-full" /></div>}>
              <WikiLocalGraph graph={graphQuery.data ?? null} loading={graphQuery.isLoading} error={graphQuery.isError || graphQuery.data === null} onRetry={() => void graphQuery.refetch()} currentSlug={selected.slug} onNavigate={navigateToPage} onExpand={() => changeView("graph")} />
            </Suspense>
          ) : null}
          <OutlineRail threads={threads} sections={selected?.sections ?? []} contentKey={read?.revision.id ?? selected?.id ?? ""} className="min-h-0 flex-1" />
        </div>
        {selected && commentsVisited ? (
          <div className={cn("min-h-0 flex-1", discussion.mode === "outline" && "hidden")}>
            <Suspense fallback={<div className="space-y-3 p-3"><Skeleton className="h-6 w-1/2" /><Skeleton className="h-24 w-full" /></div>}>
              <WikiCommentsPanel key={selected.id} workspaceId={wsId} projectId={props.projectId} pageId={selected.id} pageSlug={selected.slug} threads={threads} discussion={discussion} onDiscussion={openDiscussion} onIssue={selected.archivedAt ? undefined : openIssue} onUnlink={selected.archivedAt ? undefined : (id) => void unlinkIssue(id)} issuePending={issueAction.isPending} loading={threadQuery.isLoading} loadError={threadQuery.isError || threadQuery.data === null} />
            </Suspense>
          </div>
        ) : null}
      </aside>

      <Dialog open={!!pendingLeave} onOpenChange={(open) => { if (!open) setPendingLeave(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t(($) => $.wiki.leaveDialogTitle)}</DialogTitle>
            <DialogDescription>{t(($) => $.wiki.leaveDialogDescription)}</DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setPendingLeave(null)}>{t(($) => $.wiki.leaveDialogCancel)}</Button>
            <Button type="button" variant="destructive" size="sm" onClick={leaveAndDiscard} data-testid="wiki-leave-discard">{t(($) => $.wiki.leaveDialogConfirm)}</Button>
          </div>
        </DialogContent>
      </Dialog>

      <style>{`
        [data-wiki-comment-section].wiki-flash :is(h1, h2, h3)[id^="s-"], .wiki-flash[id^="s-"] { animation: wiki-flash-soft 1.6s ease-out; }
        @keyframes wiki-flash-soft { 0%, 60% { background-color: color-mix(in srgb, var(--brand) 18%, transparent); } 100% { background-color: transparent; } }
      `}</style>
      {(createPage.isPending || movePage.isPending || renamePage.isPending) ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center pt-1 opacity-70" aria-hidden="true"><LoaderCircle className="size-4 animate-spin motion-reduce:animate-none text-muted-foreground" /></div>
      ) : null}
    </div>
    </WikiPageMetaContext.Provider>
    </HtmlBlockHostActionsProvider>
    </AttachmentDownloadProvider>
    </EntityAttachmentsProvider>
  );
}

