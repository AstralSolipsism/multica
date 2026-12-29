import type { QueryClient } from "@tanstack/react-query";
import type { WikiTree } from "@multica/core/api";
import { getCurrentWsId } from "@multica/core/platform";
import { flattenIssueBuckets, issueKeys } from "@multica/core/issues/queries";
import { projectKeys, projectWikiTreeOptions } from "@multica/core/projects/queries";
import type { Issue, ListIssuesCache, ListProjectsResponse, Project } from "@multica/core/types";
import type { MentionItem } from "../../../editor/extensions/mention-suggestion";
import { matchesPinyin } from "../../../editor/extensions/pinyin-match";
import { formatWikiMentionId, parseWikiMentionId } from "./labrastro-wiki-link";

export const RESERVED_WIKI_SLOTS = 3;
const RECENT_WIKI_ITEMS = 5;
const MATCHED_WIKI_ITEMS = 8;

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export interface WikiMentionContextHints {
  explicitProjectId?: string | null;
  currentIssueId?: string;
  contextItems?: readonly MentionItem[];
  pathname?: string;
  searchParams?: URLSearchParams;
}

function isWikiTreeKey(wsId: string, queryKey: readonly unknown[]): queryKey is readonly [string, string, string, string, string, boolean] {
  return (
    queryKey.length === 6 &&
    queryKey[0] === "project-engineering" &&
    queryKey[1] === wsId &&
    typeof queryKey[2] === "string" &&
    queryKey[3] === "wiki" &&
    queryKey[4] === "tree"
  );
}

function isEngineeringConfigKey(
  wsId: string,
  queryKey: readonly unknown[],
): boolean {
  return (
    queryKey.length === 4 &&
    queryKey[0] === "project-engineering" &&
    queryKey[1] === wsId &&
    typeof queryKey[2] === "string" &&
    queryKey[3] === "config"
  );
}

export function isWikiMentionCacheEvent(
  wsId: string,
  event: { type: string; query: { queryKey: readonly unknown[] } },
): boolean {
  if (event.type !== "updated" && event.type !== "removed") return false;
  const { queryKey } = event.query;
  return isWikiTreeKey(wsId, queryKey) || isEngineeringConfigKey(wsId, queryKey);
}

/** Synchronous cache-only issue lookup; never triggers network fetches or writes issueKeys.detail. */
function findCachedIssueProjectId(
  qc: QueryClient,
  wsId: string,
  issueRef: string,
): string | null {
  if (!issueRef) return null;
  const direct = qc.getQueryData<Issue>(issueKeys.detail(wsId, issueRef));
  if (direct?.project_id) return direct.project_id;
  const byIdent = qc.getQueryData<Issue>(issueKeys.identifier(wsId, issueRef.toUpperCase()));
  if (byIdent?.project_id) return byIdent.project_id;

  const upper = issueRef.toUpperCase();
  const detailEntries = qc.getQueriesData?.<Issue>({ queryKey: [...issueKeys.all(wsId), "detail"] }) ?? [];
  for (const [, issue] of detailEntries) {
    if (issue && (issue.id === issueRef || issue.identifier?.toUpperCase() === upper)) {
      return issue.project_id ?? null;
    }
  }
  const listEntries = qc.getQueriesData?.<ListIssuesCache>({ queryKey: issueKeys.list(wsId) }) ?? [];
  for (const [, bucket] of listEntries) {
    if (!bucket) continue;
    for (const issue of flattenIssueBuckets(bucket)) {
      if (issue.id === issueRef || issue.identifier?.toUpperCase() === upper) {
        return issue.project_id ?? null;
      }
    }
  }
  return null;
}

/**
 * Resolve at most ONE active project id from current surface context (explicit
 * project binding, chat current context, current issue, or active route).
 */
export function resolveActiveWikiProjectId(
  qc: QueryClient,
  wsId: string | null,
  hints?: WikiMentionContextHints,
): string | null {
  if (!wsId) return null;
  if (hints?.explicitProjectId && UUID_RE.test(hints.explicitProjectId)) {
    return hints.explicitProjectId;
  }

  const currentContext = hints?.contextItems?.find((item) => item.group === "current");
  if (currentContext?.type === "project" && UUID_RE.test(currentContext.id)) {
    return currentContext.id;
  }
  if (currentContext?.type === "wiki") {
    const parsed = parseWikiMentionId(currentContext.id);
    if (parsed) return parsed.projectId;
  }
  if (currentContext?.type === "issue") {
    const projectId = findCachedIssueProjectId(qc, wsId, currentContext.id);
    if (projectId) return projectId;
  }

  if (hints?.currentIssueId) {
    const projectId = findCachedIssueProjectId(qc, wsId, hints.currentIssueId);
    if (projectId) return projectId;
  }

  const pathname =
    hints?.pathname ??
    (typeof window !== "undefined" ? window.location.pathname : "");
  const searchParams =
    hints?.searchParams ??
    (typeof window !== "undefined"
      ? new URLSearchParams(window.location.search)
      : undefined);

  const projectMatch = pathname.match(
    /^\/(?:[^/]+\/)?projects\/([^/]+)(?:\/engineering)?$/,
  );
  if (projectMatch?.[1]) {
    try {
      const candidate = decodeURIComponent(projectMatch[1]);
      if (UUID_RE.test(candidate)) return candidate;
    } catch {
      // Ignore malformed path segment.
    }
  }

  const issueMatch = pathname.match(/^\/(?:[^/]+\/)?issues\/([^/]+)$/);
  if (issueMatch?.[1]) {
    try {
      const issueRef = decodeURIComponent(issueMatch[1]);
      const projectId = findCachedIssueProjectId(qc, wsId, issueRef);
      if (projectId) return projectId;
    } catch {
      // Ignore malformed path segment.
    }
  }

  if (/^\/[^/]+\/inbox$/.test(pathname)) {
    const inboxIssue = searchParams?.get("issue");
    if (inboxIssue) {
      const projectId = findCachedIssueProjectId(qc, wsId, inboxIssue);
      if (projectId) return projectId;
    }
  }

  return null;
}

function isEngineeringDisabledError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const body = (error as { body?: unknown }).body;
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { code?: unknown }).code === "engineering_disabled"
  );
}

function hasFreshWikiTree(qc: QueryClient, wsId: string, projectId: string): boolean {
  for (const sections of [false, true] as const) {
    const key = projectKeys.wikiTree(wsId, projectId, sections);
    const data = qc.getQueryData<WikiTree | null>(key);
    const state = qc.getQueryState?.(key);
    if (data != null && state?.status !== "error" && !state?.isInvalidated) {
      return true;
    }
  }
  return false;
}

/**
 * Prefetch the light wiki tree (`sections=false`) for at most ONE active project.
 * Skips when a fresh tree is already cached, engineering is known disabled, a fetch is
 * in flight, or a prior terminal error (e.g. 409 engineering_disabled) is cached.
 */
export function prefetchActiveProjectWikiTree(
  qc: QueryClient,
  wsId: string,
  activeProjectId: string | null,
): void {
  if (!activeProjectId) return;
  const config = qc.getQueryData<{ engineering?: { enabled?: boolean } }>(
    projectKeys.engineeringConfig(wsId, activeProjectId),
  );
  if (config?.engineering?.enabled === false) return;

  if (hasFreshWikiTree(qc, wsId, activeProjectId)) {
    return;
  }

  const opts = projectWikiTreeOptions(wsId, activeProjectId, false);
  const state = qc.getQueryState?.(opts.queryKey);
  if (state?.fetchStatus === "fetching") return;
  if (state?.status === "error") {
    const configUpdatedAt =
      qc.getQueryState?.(projectKeys.engineeringConfig(wsId, activeProjectId))?.dataUpdatedAt ?? 0;
    const newlyEnabledAfter409 =
      config?.engineering?.enabled === true &&
      isEngineeringDisabledError(state.error) &&
      configUpdatedAt > state.errorUpdatedAt;
    if (!newlyEnabledAfter409) return;
  }

  void qc.prefetchQuery({ ...opts, retry: false });
}

interface CachedWikiEntry {
  projectId: string;
  slug: string;
  title: string;
  projectTitle: string;
  updatedAt: string;
}

interface WikiTreeSnapshot {
  tree: WikiTree;
  isInvalidated: boolean;
  dataUpdatedAt: number;
  dataUpdateCount: number;
  order: number;
}

function isNewerWikiSnapshot(next: WikiTreeSnapshot, prev: WikiTreeSnapshot): boolean {
  if (next.isInvalidated !== prev.isInvalidated) return !next.isInvalidated;
  if (next.dataUpdatedAt !== prev.dataUpdatedAt) return next.dataUpdatedAt > prev.dataUpdatedAt;
  if (next.dataUpdateCount !== prev.dataUpdateCount) return next.dataUpdateCount > prev.dataUpdateCount;
  return next.order > prev.order;
}

/**
 * Synchronously collect cached baseline Wiki pages across projects already in
 * `queryClient` for `wsId`, picking each project's latest valid tree snapshot
 * before filtering out archived/untitled pages and matching title or project
 * name by substring or pinyin.
 */
export function collectCachedWikiMentions(
  qc: QueryClient,
  wsId: string,
  query: string,
  activeProjectId: string | null,
): MentionItem[] {
  const cachedProjects =
    qc.getQueryData<ListProjectsResponse>(projectKeys.list(wsId))?.projects ?? [];
  const projectTitles = new Map(cachedProjects.map((p) => [p.id, p.title]));

  const snapshots = new Map<string, WikiTreeSnapshot>();
  const latestErrorAt = new Map<string, number>();
  const rawTrees =
    qc.getQueriesData?.<WikiTree | null>({
      queryKey: projectKeys.engineeringRoot(wsId),
    }) ?? [];

  for (let order = 0; order < rawTrees.length; order++) {
    const [queryKey, tree] = rawTrees[order]!;
    if (!isWikiTreeKey(wsId, queryKey)) continue;
    const projectId = queryKey[2];
    const configKey = projectKeys.engineeringConfig(wsId, projectId);
    const config = qc.getQueryData<{ engineering?: { enabled?: boolean } }>(configKey);
    const configState = qc.getQueryState?.(configKey);
    if (config?.engineering?.enabled === false || configState?.status === "error") continue;

    const state = qc.getQueryState?.(queryKey);
    if (state?.status === "error") {
      const errAt = state.errorUpdatedAt ?? 0;
      const prevErr = latestErrorAt.get(projectId);
      if (prevErr === undefined || errAt > prevErr) {
        latestErrorAt.set(projectId, errAt);
      }
      continue;
    }
    if (!tree || !Array.isArray(tree.pages)) continue;

    const candidate: WikiTreeSnapshot = {
      tree,
      isInvalidated: Boolean(state?.isInvalidated),
      dataUpdatedAt: state?.dataUpdatedAt ?? 0,
      dataUpdateCount: state?.dataUpdateCount ?? 0,
      order,
    };
    const prev = snapshots.get(projectId);
    if (!prev || isNewerWikiSnapshot(candidate, prev)) {
      snapshots.set(projectId, candidate);
    }
  }

  const entries: CachedWikiEntry[] = [];
  for (const [projectId, snapshot] of snapshots) {
    const errAt = latestErrorAt.get(projectId);
    if (
      errAt !== undefined &&
      (errAt > snapshot.dataUpdatedAt ||
        (snapshot.isInvalidated && errAt >= snapshot.dataUpdatedAt))
    ) {
      continue;
    }

    const projectTitle =
      projectTitles.get(projectId) ??
      qc.getQueryData<Project>(projectKeys.detail(wsId, projectId))?.title ??
      "";

    for (const page of snapshot.tree.pages) {
      if (page.archivedAt !== null || page.title.trim() === "") continue;
      entries.push({
        projectId,
        slug: page.slug,
        title: page.title,
        projectTitle,
        updatedAt: page.updatedAt,
      });
    }
  }

  if (entries.length === 0) return [];

  const q = query.trim().toLowerCase();
  const sortEntries = (a: CachedWikiEntry, b: CachedWikiEntry) => {
    if (activeProjectId) {
      const aActive = a.projectId === activeProjectId ? 1 : 0;
      const bActive = b.projectId === activeProjectId ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  };

  const picked = q
    ? entries
        .filter(
          (entry) =>
            entry.title.toLowerCase().includes(q) ||
            matchesPinyin(entry.title, q) ||
            (entry.projectTitle !== "" &&
              (entry.projectTitle.toLowerCase().includes(q) ||
                matchesPinyin(entry.projectTitle, q))),
        )
        .sort(sortEntries)
        .slice(0, MATCHED_WIKI_ITEMS)
    : [...entries].sort(sortEntries).slice(0, RECENT_WIKI_ITEMS);

  return picked.map((entry) => ({
    id: formatWikiMentionId(entry.projectId, entry.slug),
    label: entry.title,
    type: "wiki" as const,
    description: entry.projectTitle || undefined,
  }));
}

/**
 * Synchronize cached Wiki search items into an open `@` suggestion list:
 * replaces prior search Wiki items with the latest cached matches so newly
 * arrived pages appear and archived/renamed/disabled pages disappear, while
 * preserving curated `current` / `recent` context items.
 */
export function mergeCachedWikiMentions(
  qc: QueryClient,
  wsId: string | null,
  items: MentionItem[],
  query: string,
  activeProjectId: string | null,
  contextMode: boolean,
): MentionItem[] {
  if (!wsId || (contextMode && !query.trim())) return items;
  const isSearchWikiItem = (item: MentionItem) =>
    item.type === "wiki" && item.group !== "current" && item.group !== "recent";
  const preserved = items.filter((item) => !isSearchWikiItem(item));
  const pinnedWikiIds = new Set(
    preserved.filter((item) => item.type === "wiki").map((item) => item.id),
  );
  const fresh = collectCachedWikiMentions(qc, wsId, query, activeProjectId).filter(
    (item) => !pinnedWikiIds.has(item.id),
  );
  const prevSearchWiki = items.filter(isSearchWikiItem);
  if (
    prevSearchWiki.length === fresh.length &&
    prevSearchWiki.every(
      (item, index) =>
        item.id === fresh[index]?.id &&
        item.label === fresh[index]?.label &&
        item.description === fresh[index]?.description,
    )
  ) {
    return items;
  }
  return [...preserved, ...fresh];
}

interface WikiSuggestionAdapterOptions {
  mode?: "default" | "context";
  getContextItems?: () => MentionItem[];
  getWikiActiveProjectId?: () => string | null;
}

/** Thin plug for MentionSuggestion `buildSyncItems`: prefetches at most 1 active project and returns cached Wiki items. */
export function buildWikiMentionItems(
  qc: QueryClient,
  wsId: string,
  query: string,
  options: WikiSuggestionAdapterOptions,
): MentionItem[] {
  const activeProjectId =
    options.getWikiActiveProjectId?.() ??
    resolveActiveWikiProjectId(qc, wsId, { contextItems: options.getContextItems?.() });
  prefetchActiveProjectWikiTree(qc, wsId, activeProjectId);
  return collectCachedWikiMentions(qc, wsId, query, activeProjectId);
}

/** Thin plug for MentionSuggestion `getProps`: appends Wiki items whose tree arrived while the menu was open. */
export function withCachedWikiMentions(
  qc: QueryClient,
  items: MentionItem[],
  query: string,
  options: WikiSuggestionAdapterOptions,
): MentionItem[] {
  const wsId = getCurrentWsId();
  const activeProjectId =
    options.getWikiActiveProjectId?.() ??
    resolveActiveWikiProjectId(qc, wsId, { contextItems: options.getContextItems?.() });
  return mergeCachedWikiMentions(qc, wsId, items, query, activeProjectId, options.mode === "context");
}
