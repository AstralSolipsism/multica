import { z } from "zod";
import { labrastroBaselineCommentApi } from "./labrastro-baseline-comment-api";
import { labrastroC4Api } from "./labrastro-c4-api";
import { labrastroReleaseGateApi } from "./labrastro-release-gate-api";
import { labrastroBoundaryCheckApi } from "./labrastro-boundary-check-api";
import type { ApiClient, ApiError } from "./client";
import { clientFetch, clientFetchRaw, installLabrastroApiMethods, parseConfirmedWrite, parseRequiredResponse } from "./labrastro-api-helpers";
import { parseWithFallback } from "./schema";
import {
  WikiClauseSchema, EngineeringPendingSchema, type EngineeringPendingIssue,
  EngineeringIssueMilestonesUpdatedSchema, EngineeringUpdatedSchema, WikiArchiveResultSchema, WikiDiffSchema,
  WikiHistorySchema, WikiPageReadSchema, WikiSearchHitSchema, WikiTreeSchema, WikiWriteResultSchema,
  WikiBacklinkSchema, WikiAttachmentSchema, WikiGraphSchema, WikiVaultImportSchema, type WikiAttachment, type WikiVaultImport,
} from "./labrastro-engineering-schemas";

const headers = (workspaceId: string) => ({ "X-Workspace-ID": workspaceId, "X-Workspace-Slug": "" });
const projectPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}`;
const baselinePath = (projectId: string) => `${projectPath(projectId)}/baseline`;

const labrastroEngineeringApi = {
 ...labrastroBaselineCommentApi,
 ...labrastroC4Api,
 ...labrastroBoundaryCheckApi,
 ...labrastroReleaseGateApi,
  async uploadProjectWikiAttachment(
    this: ApiClient,
    workspaceId: string,
    file: File,
    options: { baselinePageId: string },
  ): Promise<WikiAttachment> {
    const body = new FormData();
    body.append("file", file);
    body.append("baseline_page_id", options.baselinePageId);
    const response = await clientFetchRaw(this, "/api/upload-file", {
      method: "POST", headers: headers(workspaceId), body,
    });
    const raw: unknown = await response.json();
    return parseRequiredResponse<WikiAttachment>(raw, WikiAttachmentSchema, "POST /api/upload-file");
  },
  async exportProjectWikiObsidianZip(this: ApiClient, workspaceId: string, projectId: string) {
    const endpoint = `${baselinePath(projectId)}/export.zip`;
    const response = await clientFetchRaw(this, endpoint, { headers: headers(workspaceId) });
    const filename = /filename="?([^";]+)"?/.exec(response.headers.get("Content-Disposition") ?? "")?.[1];
    return { blob: await response.blob(), filename: filename || "obsidian-vault.zip" };
  },
  async importProjectWikiObsidianZip(this: ApiClient, workspaceId: string, projectId: string, file: File, dryRun: boolean) {
    const endpoint = `${baselinePath(projectId)}/import?dry_run=${dryRun}`;
    const body = new FormData();
    body.append("file", file);
    let raw: unknown;
    try {
      const response = await clientFetchRaw(this, endpoint, {
        method: "POST", headers: headers(workspaceId), body, readOnly: dryRun,
      });
      raw = await response.json();
    } catch (error) {
      const apiError = error as Partial<ApiError> | null;
      const parsed = WikiVaultImportSchema.safeParse(apiError?.body);
      if (apiError?.status === 422 && parsed.success) return parsed.data;
      throw error;
    }
    return parseRequiredResponse<WikiVaultImport>(raw, WikiVaultImportSchema, endpoint);
  },
  async getProjectEngineeringPending(this: ApiClient, workspaceId: string, projectId: string) {
    const endpoint = `${projectPath(projectId)}/engineering/pending`;
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(workspaceId) });
    return parseRequiredResponse<{ issues: EngineeringPendingIssue[] }>(raw, EngineeringPendingSchema, endpoint);
  },
  async getProjectEngineeringConfig(this: ApiClient, workspaceId: string, projectId: string) {
    const endpoint = `${projectPath(projectId)}/engineering`;
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(workspaceId) });
    return parseWithFallback<z.infer<typeof EngineeringUpdatedSchema> | null>(raw, EngineeringUpdatedSchema, null, { endpoint });
  },
  async updateProjectEngineering(this: ApiClient, workspaceId: string, projectId: string, data: {
    enabled?: boolean; currentStage?: number; modeSummary?: string; deciderMemberIds?: string[]; stages?: { stage: number; title: string; goal?: string }[];
  }) {
    const endpoint = `${projectPath(projectId)}/engineering`;
    const raw = await clientFetch<unknown>(this, endpoint, { method: "PATCH", headers: headers(workspaceId), body: JSON.stringify({
      enabled: data.enabled, current_stage: data.currentStage, mode_summary: data.modeSummary, decider_member_ids: data.deciderMemberIds,
      stages: data.stages?.map((stage) => ({ stage: stage.stage, title: stage.title, goal: stage.goal ?? "" })),
    }) });
    return parseWithFallback<z.infer<typeof EngineeringUpdatedSchema> | null>(raw, EngineeringUpdatedSchema, null, { endpoint });
  },
  async setProjectIssueMilestones(this: ApiClient, workspaceId: string, projectId: string, data: {
    issueIds: string[]; milestone: number | null;
  }) {
    const endpoint = `${projectPath(projectId)}/engineering/issue-milestones`;
    const raw = await clientFetch<unknown>(this, endpoint, {
      method: "PATCH",
      headers: headers(workspaceId),
      body: JSON.stringify({ issue_ids: data.issueIds, milestone: data.milestone }),
    });
    return parseWithFallback<z.infer<typeof EngineeringIssueMilestonesUpdatedSchema> | null>(
      raw,
      EngineeringIssueMilestonesUpdatedSchema,
      null,
      { endpoint },
    );
  },

  async getProjectWikiTree(
    this: ApiClient,
    workspaceId: string,
    projectId: string,
    options: { sections?: boolean; includeInitialPage?: boolean; initialPage?: string } = {},
  ) {
    const query = new URLSearchParams();
    if (options.sections !== undefined) query.set("sections", String(options.sections));
    if (options.includeInitialPage) query.set("include_initial_page", "true");
    if (options.initialPage) query.set("initial_page", options.initialPage);
    const endpoint = `${baselinePath(projectId)}/tree?${query}`;
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(workspaceId) });
    return parseWithFallback<z.infer<typeof WikiTreeSchema> | null>(raw, WikiTreeSchema, null, { endpoint });
  },
  async getProjectWikiGraph(this: ApiClient, workspaceId: string, projectId: string) {
    const endpoint = `${baselinePath(projectId)}/graph`;
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(workspaceId) });
    return parseWithFallback<z.infer<typeof WikiGraphSchema> | null>(raw, WikiGraphSchema, null, { endpoint });
  },
  async getProjectWikiPage(this: ApiClient, workspaceId: string, projectId: string, page: string, options: {
    revision?: number; section?: string; with?: ("links" | "backlinks" | "related_issues" | "mentioned_issues")[];
  } = {}) {
    const query = new URLSearchParams();
    if (options.revision !== undefined) query.set("revision", String(options.revision));
    if (options.section !== undefined) query.set("section", options.section);
    if (options.with?.length) query.set("with", options.with.join(","));
    const endpoint = `${baselinePath(projectId)}/pages/${encodeURIComponent(page)}?${query}`;
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(workspaceId) });
    return parseWithFallback<z.infer<typeof WikiPageReadSchema> | null>(raw, WikiPageReadSchema, null, { endpoint });
  },
  async createProjectWikiPage(this: ApiClient, workspaceId: string, projectId: string, data: {
    title: string; slug?: string; parent?: string; after?: string; contentMarkdown?: string; changeSummary?: string; sourceIssueId?: string;
  }) {
    const endpoint = `${baselinePath(projectId)}/pages`;
    const raw = await clientFetch<unknown>(this, endpoint, { method: "POST", headers: headers(workspaceId), body: JSON.stringify({
      title: data.title, slug: data.slug, parent: data.parent, after: data.after,
      content_markdown: data.contentMarkdown, change_summary: data.changeSummary, source_issue_id: data.sourceIssueId,
    }) });
    return parseWithFallback<z.infer<typeof WikiWriteResultSchema> | null>(raw, WikiWriteResultSchema, null, { endpoint });
  },
  async listWikiClauses(this: ApiClient, workspaceId: string, projectId: string, page: string) {
    const endpoint = `${baselinePath(projectId)}/clauses?page=${encodeURIComponent(page)}`;
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(workspaceId) });
    return parseWithFallback<z.infer<typeof WikiClauseSchema>[]>(raw, z.array(WikiClauseSchema), [], { endpoint });
  },
  async activateWikiClause(this: ApiClient, workspaceId: string, projectId: string, clauseId: string, versionId: string) {
    const endpoint = `${baselinePath(projectId)}/clauses/${encodeURIComponent(clauseId)}/activate`;
    const raw = await clientFetch(this, endpoint, {
      method: "POST", headers: headers(workspaceId), body: JSON.stringify({ clause_version_id: versionId }),
    });
    return parseConfirmedWrite(raw, WikiClauseSchema, endpoint,
      (row) => row.id === clauseId && row.effective?.id === versionId && row.effective.version_state === "effective");
  },
  async writeProjectWikiPage(this: ApiClient, workspaceId: string, projectId: string, page: string, data: {
    draftClauseKeys?: string[]; editKindHint?: string; baseRevisionNumber: number; contentMarkdown?: string; section?: string; deleteSection?: string; changeSummary?: string; sourceIssueId?: string | null;
  }) {
    const endpoint = `${baselinePath(projectId)}/pages/${encodeURIComponent(page)}/content`;
    const raw = await clientFetch<unknown>(this, endpoint, { method: "PUT", headers: headers(workspaceId), body: JSON.stringify({
      draft_clause_keys: data.draftClauseKeys, edit_kind_hint: data.editKindHint,
      base_revision_number: data.baseRevisionNumber, content_markdown: data.contentMarkdown,
      section: data.section, delete_section: data.deleteSection, change_summary: data.changeSummary, source_issue_id: data.sourceIssueId,
    }) });
    return parseWithFallback<z.infer<typeof WikiWriteResultSchema> | null>(raw, WikiWriteResultSchema, null, { endpoint });
  },
  async renameProjectWikiPage(this: ApiClient, workspaceId: string, projectId: string, page: string, data: {
    baseRevisionNumber: number; title?: string; slug?: string; changeSummary?: string; sourceIssueId?: string;
  }) {
    const endpoint = `${baselinePath(projectId)}/pages/${encodeURIComponent(page)}`;
    const raw = await clientFetch<unknown>(this, endpoint, { method: "PATCH", headers: headers(workspaceId), body: JSON.stringify({
      base_revision_number: data.baseRevisionNumber, title: data.title, slug: data.slug,
      change_summary: data.changeSummary, source_issue_id: data.sourceIssueId,
    }) });
    return parseWithFallback<z.infer<typeof WikiWriteResultSchema> | null>(raw, WikiWriteResultSchema, null, { endpoint });
  },
  async moveProjectWikiPage(this: ApiClient, workspaceId: string, projectId: string, page: string, data: {
    baseRevisionNumber: number; parent?: string | null; after?: string; changeSummary?: string; sourceIssueId?: string;
  }) {
    const endpoint = `${baselinePath(projectId)}/pages/${encodeURIComponent(page)}`;
    const raw = await clientFetch<unknown>(this, endpoint, { method: "PATCH", headers: headers(workspaceId), body: JSON.stringify({
      base_revision_number: data.baseRevisionNumber, parent: data.parent, after: data.after,
      change_summary: data.changeSummary, source_issue_id: data.sourceIssueId,
    }) });
    return parseWithFallback<z.infer<typeof WikiWriteResultSchema> | null>(raw, WikiWriteResultSchema, null, { endpoint });
  },
  async archiveProjectWikiPage(this: ApiClient, workspaceId: string, projectId: string, page: string, data: {
    baseRevisionNumber: number; recursive?: boolean; changeSummary?: string; sourceIssueId?: string;
  }) {
    const endpoint = `${baselinePath(projectId)}/pages/${encodeURIComponent(page)}/archive`;
    const raw = await clientFetch<unknown>(this, endpoint, { method: "POST", headers: headers(workspaceId), body: JSON.stringify({
      base_revision_number: data.baseRevisionNumber, recursive: data.recursive, change_summary: data.changeSummary, source_issue_id: data.sourceIssueId,
    }) });
    return parseWithFallback<z.infer<typeof WikiArchiveResultSchema> | null>(raw, WikiArchiveResultSchema, null, { endpoint });
  },
  async restoreProjectWikiPage(this: ApiClient, workspaceId: string, projectId: string, page: string, data: {
    baseRevisionNumber: number; recursive?: boolean; parent?: string; changeSummary?: string; sourceIssueId?: string;
  }) {
    const endpoint = `${baselinePath(projectId)}/pages/${encodeURIComponent(page)}/restore`;
    const raw = await clientFetch<unknown>(this, endpoint, { method: "POST", headers: headers(workspaceId), body: JSON.stringify({
      base_revision_number: data.baseRevisionNumber, recursive: data.recursive, parent: data.parent, change_summary: data.changeSummary, source_issue_id: data.sourceIssueId,
    }) });
    return parseWithFallback<z.infer<typeof WikiArchiveResultSchema> | null>(raw, WikiArchiveResultSchema, null, { endpoint });
  },
  async getProjectWikiPageHistory(this: ApiClient, workspaceId: string, projectId: string, page: string, options: { limit?: number; before?: number } = {}) {
    const query = new URLSearchParams({ with_content: "false" });
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.before !== undefined) query.set("before", String(options.before));
    const endpoint = `${baselinePath(projectId)}/pages/${encodeURIComponent(page)}/revisions?${query}`;
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(workspaceId) });
    return parseWithFallback<z.infer<typeof WikiHistorySchema> | null>(raw, WikiHistorySchema, null, { endpoint });
  },
  async getProjectWikiPageRevision(this: ApiClient, workspaceId: string, projectId: string, page: string, revision: number) {
    const endpoint = `${baselinePath(projectId)}/pages/${encodeURIComponent(page)}/revisions/${revision}`;
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(workspaceId) });
    return parseWithFallback<z.infer<typeof WikiPageReadSchema> | null>(raw, WikiPageReadSchema, null, { endpoint });
  },
  async diffProjectWikiPage(this: ApiClient, workspaceId: string, projectId: string, page: string, options: { from: number; to?: number }) {
    const query = new URLSearchParams({ from: String(options.from) });
    if (options.to !== undefined) query.set("to", String(options.to));
    const endpoint = `${baselinePath(projectId)}/pages/${encodeURIComponent(page)}/diff?${query}`;
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(workspaceId) });
    return parseWithFallback<z.infer<typeof WikiDiffSchema> | null>(raw, WikiDiffSchema, null, { endpoint });
  },
  async rollbackProjectWikiPage(this: ApiClient, workspaceId: string, projectId: string, page: string, data: {
    revisionNumber: number; baseRevisionNumber: number; contentOnly?: boolean; changeSummary?: string; sourceIssueId?: string;
  }) {
    const endpoint = `${baselinePath(projectId)}/pages/${encodeURIComponent(page)}/rollback`;
    const raw = await clientFetch<unknown>(this, endpoint, { method: "POST", headers: headers(workspaceId), body: JSON.stringify({
      revision_number: data.revisionNumber, base_revision_number: data.baseRevisionNumber,
      content_only: data.contentOnly, change_summary: data.changeSummary, source_issue_id: data.sourceIssueId,
    }) });
    return parseWithFallback<z.infer<typeof WikiWriteResultSchema> | null>(raw, WikiWriteResultSchema, null, { endpoint });
  },
  async searchProjectWiki(this: ApiClient, workspaceId: string, projectId: string, q: string, options: { limit?: number } = {}) {
    const query = new URLSearchParams({ q });
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const endpoint = `${baselinePath(projectId)}/search?${query}`;
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(workspaceId) });
    return parseWithFallback<{ results: z.infer<typeof WikiSearchHitSchema>[] } | null>(raw, z.object({ results: z.array(WikiSearchHitSchema) }), null, { endpoint });
  },
  async getProjectWikiBacklinks(this: ApiClient, workspaceId: string, projectId: string, page: string) {
    const endpoint = `${baselinePath(projectId)}/pages/${encodeURIComponent(page)}/backlinks`;
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(workspaceId) });
    return parseWithFallback<{ backlinks: z.infer<typeof WikiBacklinkSchema>[] } | null>(raw, z.object({ backlinks: z.array(WikiBacklinkSchema) }), null, { endpoint });
  },
};
export type LabrastroEngineeringApi = typeof labrastroEngineeringApi;
export function installLabrastroEngineeringApi(target: { prototype: ApiClient }): void {
  installLabrastroApiMethods(target, labrastroEngineeringApi);
}
