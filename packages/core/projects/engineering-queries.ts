// Fork-owned engineering query keys and query options (engineering config
// and the baseline wiki tree). Spread into `projectKeys` and re-exported from
// `./queries` so upstream files and existing views keep their import paths
// (see docs/engineering/upstream-sync-checklist.md).
//
// This module must not import `./queries`: queries.ts spreads
// engineeringProjectKeys into projectKeys, and a back-import would make module
// initialization order-dependent.

import { createContext } from "react";
import { refreshIssueTableQueries } from "../issues/projection-refresh";
import type { IssueTableQuerySpec } from "../types";
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { api, type EngineeringStage, type WikiPageRead } from "../api";
import { engineeringProjectKeys } from "./engineering-query-keys";

export { engineeringProjectKeys } from "./engineering-query-keys";

export type WikiPageReadWith = "links" | "backlinks" | "related_issues" | "mentioned_issues";

export const WIKI_PAGE_READ_OPTIONS: { with: WikiPageReadWith[] } = {
  with: ["links", "backlinks", "related_issues", "mentioned_issues"],
};

/** Seeds the full page read cache from tree?include_initial_page=true without
 *  ever downgrading a newer revision already cached. Never touches issueKeys.detail. */
export function seedInitialWikiPage(
  queryClient: QueryClient,
  wsId: string,
  projectId: string,
  initialPage: WikiPageRead | null | undefined,
): void {
  if (!initialPage) return;
  const key = projectWikiPageOptions(wsId, projectId, initialPage.page.slug, WIKI_PAGE_READ_OPTIONS).queryKey;
  const existing = queryClient.getQueryData<WikiPageRead | null>(key);
  if (existing && existing.revision.revisionNumber > initialPage.revision.revisionNumber) {
    return;
  }
  queryClient.setQueryData(key, initialPage);
}

export function refreshEngineeringIssueTables(qc: QueryClient, wsId: string, projectId: string) {
  refreshIssueTableQueries(qc, wsId, ({ queryKey }) => {
    // Rows and groups key on the spec directly, facets on the enclosing request.
    const request = queryKey[4] as IssueTableQuerySpec | { query: IssueTableQuerySpec };
    const spec = "query" in request ? request.query : request;
    return spec.scope.kind === "project" && spec.scope.project_id === projectId && spec.filters.milestone !== undefined;
  });
}

export type EngineeringIssueConfig = NonNullable<Awaited<ReturnType<typeof api.getProjectEngineeringConfig>>>;
export const EngineeringIssuesContext = createContext<EngineeringIssueConfig | null>(null);

/** Configuration only, without legacy chapter payloads. */
export function projectEngineeringConfigOptions(wsId: string, projectId: string) {
  return queryOptions({
    queryKey: engineeringProjectKeys.engineeringConfig(wsId, projectId),
    queryFn: () => api.getProjectEngineeringConfig(wsId, projectId),
  });
}

export function projectEngineeringDecisionIssuesOptions(wsId: string, projectId: string) {
  return queryOptions({
    queryKey: engineeringProjectKeys.engineeringDecisionIssues(wsId, projectId),
    queryFn: () => api.getProjectEngineeringPending(wsId, projectId),
    select: (data) => data.issues,
    enabled: Boolean(wsId && projectId),
  });
}

export function projectWikiTreeOptions(
  wsId: string,
  projectId: string,
  sections = false,
  options: { includeInitialPage?: boolean; initialPage?: string } = {},
) {
  return queryOptions({
    queryKey: engineeringProjectKeys.wikiTree(wsId, projectId, sections),
    queryFn: () => api.getProjectWikiTree(wsId, projectId, { sections, ...options }),
  });
}

export function projectWikiGraphOptions(wsId: string, projectId: string) {
  return queryOptions({
    queryKey: engineeringProjectKeys.wikiGraph(wsId, projectId),
    queryFn: () => api.getProjectWikiGraph(wsId, projectId),
    staleTime: 60_000,
  });
}

export function projectWikiPageOptions(
  wsId: string,
  projectId: string,
  page: string,
  options: { revision?: number; section?: string; with?: WikiPageReadWith[] } = {},
) {
  return queryOptions({
    queryKey: engineeringProjectKeys.wikiPage(wsId, projectId, page, options as Record<string, unknown>),
    queryFn: () => api.getProjectWikiPage(wsId, projectId, page, options),
  });
}

export function projectWikiHistoryOptions(wsId: string, projectId: string, page: string, options: { limit?: number; before?: number } = {}) {
  return queryOptions({
    queryKey: engineeringProjectKeys.wikiHistory(wsId, projectId, page, options as Record<string, unknown>),
    queryFn: () => api.getProjectWikiPageHistory(wsId, projectId, page, options),
  });
}

export function projectWikiRevisionOptions(wsId: string, projectId: string, page: string, revision: number) {
  return queryOptions({
    queryKey: [...engineeringProjectKeys.wikiPageAll(wsId, projectId, page), "revision", revision],
    queryFn: () => api.getProjectWikiPageRevision(wsId, projectId, page, revision),
  });
}

function parseRfc3339Nano(timestamp: string): bigint {
  const fraction = /\.(\d{1,9})(?=Z$|[+-]\d{2}:\d{2}$)/.exec(timestamp);
  const seconds = Date.parse(fraction ? timestamp.replace(fraction[0], "") : timestamp);
  if (!Number.isFinite(seconds)) return 0n;
  return BigInt(seconds) * 1_000_000n + BigInt((fraction?.[1] ?? "").padEnd(9, "0"));
}

export function compareRfc3339Nano(a: string, b: string): number {
  const difference = parseRfc3339Nano(a) - parseRfc3339Nano(b);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

export function projectWikiSearchOptions(wsId: string, projectId: string, q: string, limit?: number) {
  return queryOptions({
    queryKey: engineeringProjectKeys.wikiSearch(wsId, projectId, q),
    queryFn: () => api.searchProjectWiki(wsId, projectId, q, { limit }),
  });
}

export * from "./baseline-comment-queries";
export * from "./baseline-comment-anchors";
export { clauseOptions } from "./clause-queries";
export { issueVerdictsOptions } from "./verdict-queries";
export { type BoundaryComparison, issueBoundaryCheckOptions } from "./boundary-check-queries";
export { clauseBindingKeys, issueClauseBindingsOptions, issueContractReceiptsOptions } from "./clause-binding-queries";
export {
  traceabilityOptions, type TraceBinding, type TraceRow,
  impactPreviewOptions, type ImpactPreview, type ImpactRequest,
} from "./traceability-queries";
export * from "./wiki-agent-queries";
export * from "./wiki-checks-queries";
export * from "./intent-queries";

export { issueReleaseHistoryOptions, releasePolicyOptions } from "./release-gates";

export function wikiAnchorTarget(page: string, section?: string, thread?: string) {
  return { tab: "wiki", page, ...(section && { section }), ...(thread && { thread }) } as const;
}

export function engineeringStageNumbers(configured: Iterable<number>, bound: Iterable<number>, current: number) {
  const numbers = new Set([...configured, ...bound]);
  if (current <= Math.max(0, ...numbers)) numbers.add(current);
  return [...numbers].sort((a, b) => a - b);
}

export function engineeringMilestoneOptions(
  stages: readonly EngineeringStage[], bindings: Readonly<Record<string, number>>, current: number, allowNew: boolean,
) {
  const titles = new Map(stages.map(({ stage, title }) => [stage, title.trim()]));
  const numbers = engineeringStageNumbers(titles.keys(), Object.values(bindings), current);
  if (allowNew) numbers.push((numbers.at(-1) ?? 0) + 1);
  return numbers.map(value => ({ value, title: titles.get(value) }));
}
