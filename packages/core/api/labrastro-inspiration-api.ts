// Labrastro inspiration API. Transport and response validation stay here so
// every view shares the same real kb-backed contract.
import type { ApiClient } from "./client";
import {
  clientFetch,
  installLabrastroApiMethods,
  parseRequiredResponse,
} from "./labrastro-api-helpers";
import {
  InspirationCommentJobSchema,
  InspirationCommentRefreshSchema,
  InspirationConceptDetailSchema,
  InspirationConceptListSchema,
  InspirationIngestJobsSchema,
  InspirationIngestResultSchema,
  InspirationItemDetailSchema,
  InspirationItemListSchema,
  InspirationManagementAgentSchema,
  InspirationOperationSchema,
  InspirationReviewSchema,
  InspirationStatusSchema,
  InspirationSubmissionListSchema,
  InspirationUndoSchema,
  type InspirationConceptDetail,
  type InspirationConceptInput,
  type InspirationConceptUpdate,
  type InspirationIngestResult,
  type InspirationItemDetail,
  type InspirationItemList,
  type InspirationManagementAgent,
  type InspirationMountInput,
  type InspirationOperation,
  type InspirationPurpose,
  type InspirationReview,
  type InspirationReviewKind,
  type InspirationStatus,
  type InspirationSubmissionList,
} from "./labrastro-inspiration-schemas";
import type { z } from "zod";

function workspaceHeaders(wsId: string): Record<string, string> {
  return { "X-Workspace-ID": wsId, "X-Workspace-Slug": "" };
}

function itemPath(platform: string, platformItemId: string): string {
  return `/api/inspiration/items/${encodeURIComponent(platform)}/${encodeURIComponent(platformItemId)}`;
}

export function inspirationMediaPath(
  platform: string,
  platformItemId: string,
  variant: string,
  fallback = false,
  workspaceId?: string,
): string {
  const search = new URLSearchParams();
  if (workspaceId) search.set("workspace_id", workspaceId);
  if (fallback) search.set("fallback", "1");
  const suffix = search.size ? `?${search}` : "";
  return `${itemPath(platform, platformItemId)}/media/${encodeURIComponent(variant)}${suffix}`;
}

export function inspirationMediaUrl(
  baseUrl: string,
  platform: string,
  platformItemId: string,
  variant: string,
  fallback = false,
  workspaceId?: string,
): string {
  const path = inspirationMediaPath(platform, platformItemId, variant, fallback, workspaceId);
  if (!baseUrl) return path;
  return `${baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl}${path}`;
}

export const inspirationKeys = {
  all: (wsId: string) => ["inspiration", wsId] as const,
  status: (wsId: string) => [...inspirationKeys.all(wsId), "status"] as const,
  items: (wsId: string) => [...inspirationKeys.all(wsId), "items"] as const,
  gallery: (wsId: string) => [...inspirationKeys.items(wsId), "gallery"] as const,
  mount: (wsId: string) => [...inspirationKeys.items(wsId), "mount"] as const,
  item: (wsId: string, platform: string, platformItemId: string) =>
    [...inspirationKeys.items(wsId), "detail", platform, platformItemId] as const,
  concepts: (wsId: string) => [...inspirationKeys.all(wsId), "concepts"] as const,
  review: (wsId: string) => [...inspirationKeys.all(wsId), "review"] as const,
  submissions: (wsId: string) => [...inspirationKeys.all(wsId), "submissions"] as const,
  jobs: (wsId: string) => [...inspirationKeys.all(wsId), "jobs"] as const,
  managementAgent: (wsId: string) => [...inspirationKeys.all(wsId), "management-agent"] as const,
};

const labrastroInspirationApi = {
  async getInspirationStatus(this: ApiClient, wsId: string): Promise<InspirationStatus> {
    const raw = await clientFetch<unknown>(this, "/api/inspiration/status", { headers: workspaceHeaders(wsId) });
    return parseRequiredResponse(raw, InspirationStatusSchema, "GET /api/inspiration/status");
  },

  async listInspirationItems(
    this: ApiClient,
    wsId: string,
    params: {
      category?: string;
      concept_id?: string;
      content_type?: "video" | "post";
      purpose?: InspirationPurpose;
      q?: string;
      offset?: number;
      limit?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<InspirationItemList> {
    const search = new URLSearchParams();
    for (const key of ["category", "concept_id", "content_type", "purpose", "q"] as const) {
      const value = params[key];
      if (value) search.set(key, value);
    }
    if (params.offset !== undefined) search.set("offset", String(params.offset));
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    const suffix = search.size ? `?${search}` : "";
    const raw = await clientFetch<unknown>(this, `/api/inspiration/items${suffix}`, {
      headers: workspaceHeaders(wsId),
      signal: params.signal,
    });
    return parseRequiredResponse(raw, InspirationItemListSchema, "GET /api/inspiration/items");
  },

  async getInspirationItem(
    this: ApiClient,
    wsId: string,
    platform: string,
    platformItemId: string,
  ): Promise<InspirationItemDetail> {
    const raw = await clientFetch<unknown>(this, itemPath(platform, platformItemId), { headers: workspaceHeaders(wsId) });
    return parseRequiredResponse<InspirationItemDetail>(raw, InspirationItemDetailSchema, "GET /api/inspiration/items/:platform/:id");
  },

  async refreshInspirationComments(
    this: ApiClient,
    wsId: string,
    platform: string,
    platformItemId: string,
  ): Promise<z.infer<typeof InspirationCommentRefreshSchema>> {
    const raw = await clientFetch<unknown>(this, `${itemPath(platform, platformItemId)}/comments/refresh`, {
      method: "POST", headers: workspaceHeaders(wsId),
    });
    return parseRequiredResponse(raw, InspirationCommentRefreshSchema, "POST /api/inspiration/items/:platform/:id/comments/refresh");
  },

  async getInspirationCommentJob(
    this: ApiClient,
    wsId: string,
    platform: string,
    platformItemId: string,
    jobId: string,
    signal?: AbortSignal,
  ): Promise<z.infer<typeof InspirationCommentJobSchema>> {
    const path = `${itemPath(platform, platformItemId)}/comments/refresh/${encodeURIComponent(jobId)}`;
    const raw = await clientFetch<unknown>(this, path, { headers: workspaceHeaders(wsId), signal });
    return parseRequiredResponse(raw, InspirationCommentJobSchema, "GET /api/inspiration/items/:platform/:id/comments/refresh/:jobId");
  },

  async updateInspirationItemCategories(
    this: ApiClient,
    wsId: string,
    platform: string,
    platformItemId: string,
    categories: string[],
  ): Promise<InspirationOperation> {
    const raw = await clientFetch<unknown>(this, `${itemPath(platform, platformItemId)}/categories`, {
      method: "PUT",
      headers: workspaceHeaders(wsId),
      body: JSON.stringify({ categories }),
    });
    return parseRequiredResponse(raw, InspirationOperationSchema, "PUT /api/inspiration/items/:platform/:id/categories");
  },

  async updateInspirationItemPurposes(
    this: ApiClient,
    wsId: string,
    platform: string,
    platformItemId: string,
    purposes: InspirationPurpose[],
  ): Promise<InspirationOperation> {
    const raw = await clientFetch<unknown>(this, `${itemPath(platform, platformItemId)}/purposes`, {
      method: "PUT",
      headers: workspaceHeaders(wsId),
      body: JSON.stringify({ purposes }),
    });
    return parseRequiredResponse(raw, InspirationOperationSchema, "PUT /api/inspiration/items/:platform/:id/purposes");
  },

  async getInspirationManagementAgent(this: ApiClient, wsId: string): Promise<InspirationManagementAgent> {
    const raw = await clientFetch<unknown>(this, "/api/inspiration/management-agent", { headers: workspaceHeaders(wsId) });
    return parseRequiredResponse(raw, InspirationManagementAgentSchema, "GET /api/inspiration/management-agent");
  },

  async setInspirationManagementAgent(this: ApiClient, wsId: string, agentId: string | null): Promise<InspirationManagementAgent> {
    const raw = await clientFetch<unknown>(this, "/api/inspiration/management-agent", {
      method: "PUT",
      headers: workspaceHeaders(wsId),
      body: JSON.stringify({ agent_id: agentId }),
    });
    return parseRequiredResponse(raw, InspirationManagementAgentSchema, "PUT /api/inspiration/management-agent");
  },

  async ingestInspiration(this: ApiClient, wsId: string, input: string, note?: string): Promise<InspirationIngestResult> {
    const raw = await clientFetch<unknown>(this, "/api/inspiration/ingest", {
      method: "POST",
      headers: workspaceHeaders(wsId),
      body: JSON.stringify({ input, ...(note ? { note } : {}) }),
    });
    return parseRequiredResponse(raw, InspirationIngestResultSchema, "POST /api/inspiration/ingest");
  },

  async listInspirationIngestJobs(
    this: ApiClient,
    wsId: string,
    scope: "mine" | "all" = "mine",
  ): Promise<z.infer<typeof InspirationIngestJobsSchema>> {
    const raw = await clientFetch<unknown>(this, `/api/inspiration/ingest/jobs?scope=${scope}`, { headers: workspaceHeaders(wsId) });
    return parseRequiredResponse(raw, InspirationIngestJobsSchema, "GET /api/inspiration/ingest/jobs");
  },

  async createInspirationCategory(this: ApiClient, wsId: string, input: { path: string }): Promise<InspirationOperation> {
    const raw = await clientFetch<unknown>(this, "/api/inspiration/categories", {
      method: "POST",
      headers: workspaceHeaders(wsId),
      body: JSON.stringify(input),
    });
    return parseRequiredResponse(raw, InspirationOperationSchema, "POST /api/inspiration/categories");
  },

  async listInspirationConcepts(this: ApiClient, wsId: string): Promise<z.infer<typeof InspirationConceptListSchema>> {
    const raw = await clientFetch<unknown>(this, "/api/inspiration/concepts", { headers: workspaceHeaders(wsId) });
    return parseRequiredResponse(raw, InspirationConceptListSchema, "GET /api/inspiration/concepts");
  },

  async getInspirationConcept(this: ApiClient, wsId: string, conceptId: string): Promise<InspirationConceptDetail> {
    const raw = await clientFetch<unknown>(this, `/api/inspiration/concepts/${encodeURIComponent(conceptId)}`, { headers: workspaceHeaders(wsId) });
    return parseRequiredResponse(raw, InspirationConceptDetailSchema, "GET /api/inspiration/concepts/:id");
  },

  async createInspirationConcept(this: ApiClient, wsId: string, input: InspirationConceptInput): Promise<InspirationOperation> {
    const raw = await clientFetch<unknown>(this, "/api/inspiration/concepts", {
      method: "POST",
      headers: workspaceHeaders(wsId),
      body: JSON.stringify(input),
    });
    return parseRequiredResponse(raw, InspirationOperationSchema, "POST /api/inspiration/concepts");
  },

  async updateInspirationConcept(this: ApiClient, wsId: string, conceptId: string, input: InspirationConceptUpdate): Promise<InspirationOperation> {
    const raw = await clientFetch<unknown>(this, `/api/inspiration/concepts/${encodeURIComponent(conceptId)}`, {
      method: "PUT",
      headers: workspaceHeaders(wsId),
      body: JSON.stringify(input),
    });
    return parseRequiredResponse(raw, InspirationOperationSchema, "PUT /api/inspiration/concepts/:id");
  },

  async mountInspirationConcept(this: ApiClient, wsId: string, conceptId: string, input: InspirationMountInput): Promise<InspirationOperation> {
    const raw = await clientFetch<unknown>(this, `/api/inspiration/concepts/${encodeURIComponent(conceptId)}/mount`, {
      method: "POST",
      headers: workspaceHeaders(wsId),
      body: JSON.stringify(input),
    });
    return parseRequiredResponse(raw, InspirationOperationSchema, "POST /api/inspiration/concepts/:id/mount");
  },

  async unmountInspirationConcept(this: ApiClient, wsId: string, conceptId: string, itemKey: string): Promise<InspirationOperation> {
    const raw = await clientFetch<unknown>(this, `/api/inspiration/concepts/${encodeURIComponent(conceptId)}/unmount`, {
      method: "POST",
      headers: workspaceHeaders(wsId),
      body: JSON.stringify({ item_key: itemKey }),
    });
    return parseRequiredResponse(raw, InspirationOperationSchema, "POST /api/inspiration/concepts/:id/unmount");
  },

  async getInspirationReview(this: ApiClient, wsId: string, kind: InspirationReviewKind = "all"): Promise<InspirationReview> {
    const raw = await clientFetch<unknown>(this, `/api/inspiration/review?kind=${kind}`, { headers: workspaceHeaders(wsId) });
    return parseRequiredResponse(raw, InspirationReviewSchema, "GET /api/inspiration/review");
  },

  async decideInspirationReview(
    this: ApiClient,
    wsId: string,
    input: { review_id: string; action: "approve" | "reject" | "reclassify"; category?: string; reject_reason?: string },
  ): Promise<InspirationOperation> {
    const raw = await clientFetch<unknown>(this, "/api/inspiration/review/decide", {
      method: "POST",
      headers: workspaceHeaders(wsId),
      body: JSON.stringify(input),
    });
    return parseRequiredResponse(raw, InspirationOperationSchema, "POST /api/inspiration/review/decide");
  },

  async batchApproveInspirationReview(this: ApiClient, wsId: string, reviewIds: string[]): Promise<InspirationOperation> {
    const raw = await clientFetch<unknown>(this, "/api/inspiration/review/batch-approve", {
      method: "POST",
      headers: workspaceHeaders(wsId),
      body: JSON.stringify({ review_ids: reviewIds }),
    });
    return parseRequiredResponse(raw, InspirationOperationSchema, "POST /api/inspiration/review/batch-approve");
  },

  async getMyInspirationSubmissions(this: ApiClient, wsId: string): Promise<InspirationSubmissionList> {
    const raw = await clientFetch<unknown>(this, "/api/inspiration/my-submissions", { headers: workspaceHeaders(wsId) });
    return parseRequiredResponse(raw, InspirationSubmissionListSchema, "GET /api/inspiration/my-submissions");
  },

  async dismissMyInspirationSubmissions(
    this: ApiClient,
    wsId: string,
    input: { all_closed: true } | { record_keys: string[] },
  ): Promise<InspirationOperation> {
    const raw = await clientFetch<unknown>(this, "/api/inspiration/my-submissions/dismiss", {
      method: "POST",
      headers: workspaceHeaders(wsId),
      body: JSON.stringify(input),
    });
    return parseRequiredResponse(raw, InspirationOperationSchema, "POST /api/inspiration/my-submissions/dismiss");
  },

  async undoInspirationOperation(this: ApiClient, wsId: string, operationId: string): Promise<InspirationOperation> {
    const raw = await clientFetch<unknown>(this, `/api/inspiration/operations/${encodeURIComponent(operationId)}/undo`, {
      method: "POST",
      headers: workspaceHeaders(wsId),
      body: "{}",
    });
    return parseRequiredResponse(raw, InspirationUndoSchema, "POST /api/inspiration/operations/:id/undo");
  },
};

export type LabrastroInspirationApi = typeof labrastroInspirationApi;

export function installLabrastroInspirationApi(target: { prototype: ApiClient }): void {
  installLabrastroApiMethods(target, labrastroInspirationApi);
}
