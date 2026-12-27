import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, installLabrastroApiMethods, parseRequiredResponse } from "./labrastro-api-helpers";

const headers = (workspaceId: string) => ({ "X-Workspace-ID": workspaceId, "X-Workspace-Slug": "" });
const issuePath = (issueId: string) => `/api/issues/${encodeURIComponent(issueId)}/baseline-bindings`;

export const IssueClauseBindingVersionSchema = z.object({
  id: z.string(),
  revision_number: z.number().int().nonnegative(),
  version_state: z.enum(["draft", "approved_pending", "effective", "superseded", "retired", "unknown"]).catch("unknown"),
}).transform((version) => ({
  id: version.id,
  revisionNumber: version.revision_number,
  versionState: version.version_state,
}));
export type IssueClauseBindingVersion = z.infer<typeof IssueClauseBindingVersionSchema>;

export const IssueClauseBindingSchema = z.object({
  origin: z.literal("clause_binding"),
  id: z.string(),
  issue_id: z.string(),
  issue_project_id: z.string(),
  historical: z.boolean().default(false),
  target_disabled: z.boolean().optional(),
  pinned_revision: z.boolean().optional(),
  target_project_id: z.string(),
  clause_id: z.string(),
  clause_key: z.string(),
  title: z.string().default(""),
  page_slug: z.string().default(""),
  page_title: z.string().default(""),
  section_anchor: z.string().default(""),
  relation_kind: z.enum(["follows", "changes", "verifies"]),
  basis_clause_version_id: z.string().nullable().default(null),
  target_clause_version_id: z.string().nullable().default(null),
  basis: IssueClauseBindingVersionSchema.nullable().default(null),
  target: IssueClauseBindingVersionSchema.nullable().default(null),
  latest_effective: IssueClauseBindingVersionSchema.nullable().default(null),
  basis_superseded: z.boolean().default(false),
  target_matches_effective: z.boolean().default(false),
}).transform((binding) => ({
  origin: binding.origin,
  id: binding.id,
  issueId: binding.issue_id,
  issueProjectId: binding.issue_project_id,
  historical: binding.historical,
  targetDisabled: binding.target_disabled,
  pinnedRevision: binding.pinned_revision,
  targetProjectId: binding.target_project_id,
  clauseId: binding.clause_id,
  clauseKey: binding.clause_key,
  title: binding.title,
  pageSlug: binding.page_slug,
  pageTitle: binding.page_title,
  sectionAnchor: binding.section_anchor,
  relationKind: binding.relation_kind,
  basisVersionId: binding.basis_clause_version_id,
  targetVersionId: binding.target_clause_version_id,
  basis: binding.basis,
  target: binding.target,
  latestEffective: binding.latest_effective,
  basisSuperseded: binding.basis_superseded,
  targetMatchesEffective: binding.target_matches_effective,
}));
export type IssueClauseBinding = z.infer<typeof IssueClauseBindingSchema>;

export const IssueClauseBindingListSchema = z.object({
  items: z.array(z.unknown()).default([]),
  restricted_count: z.number().int().nonnegative().default(0),
}).transform((response) => {
  const items: IssueClauseBinding[] = [];
  for (const item of response.items) {
    const parsed = IssueClauseBindingSchema.safeParse(item);
    if (parsed.success) items.push(parsed.data);
  }
  return { items, restrictedCount: response.restricted_count };
});
export type IssueClauseBindingList = z.infer<typeof IssueClauseBindingListSchema>;

export type IssueClauseBindingInput = {
  projectId: string;
  clauseId: string;
  relationKind: "follows" | "changes" | "verifies";
  basisVersionId?: string | null;
  targetVersionId?: string | null;
};

const wireBody = (data: IssueClauseBindingInput) => ({
  project_id: data.projectId,
  clause_id: data.clauseId,
  relation_kind: data.relationKind,
  basis_clause_version_id: data.basisVersionId ?? null,
  target_clause_version_id: data.targetVersionId ?? null,
});

const deliveredClause = z.object({ clause_key: z.string(), revision_number: z.number() });
const contractContext = z.object({
  receipts: z.array(z.object({
    id: z.string(),
    issue_project_id: z.string().optional(),
    task_id: z.string(),
    workflow_step: z.string(),
    snapshot_sha256: z.string(),
    assembled_clauses: z.array(deliveredClause),
    omitted_clauses: z.array(deliveredClause),
  })),
});

const labrastroClauseBindingApi = {
  async getIssueContractReceipts(this: ApiClient, workspaceId: string, issueId: string) {
    const endpoint = `/api/issues/${encodeURIComponent(issueId)}/contract-context`;
    const raw = await clientFetch(this, endpoint, { headers: headers(workspaceId) });
    return parseRequiredResponse<z.infer<typeof contractContext>>(raw, contractContext, endpoint).receipts;
  },

  async getIssueClauseBindings(this: ApiClient, workspaceId: string, issueId: string) {
    const endpoint = issuePath(issueId);
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(workspaceId) });
    return parseRequiredResponse<IssueClauseBindingList>(raw, IssueClauseBindingListSchema, `GET ${endpoint}`);
  },

  async createIssueClauseBinding(this: ApiClient, workspaceId: string, issueId: string, data: IssueClauseBindingInput) {
    await clientFetch<unknown>(this, issuePath(issueId), {
      method: "POST", headers: headers(workspaceId), body: JSON.stringify(wireBody(data)),
    });
  },

  async updateIssueClauseBinding(this: ApiClient, workspaceId: string, issueId: string, bindingId: string, data: IssueClauseBindingInput) {
    await clientFetch<unknown>(this, issuePath(issueId), {
      method: "PUT", headers: headers(workspaceId), body: JSON.stringify({ id: bindingId, ...wireBody(data) }),
    });
  },

  async deleteIssueClauseBinding(this: ApiClient, workspaceId: string, issueId: string, bindingId: string) {
    await clientFetch<unknown>(this, `${issuePath(issueId)}/${encodeURIComponent(bindingId)}`, {
      method: "DELETE", headers: headers(workspaceId),
    });
  },
};

export type LabrastroClauseBindingApi = typeof labrastroClauseBindingApi;
export function installLabrastroClauseBindingApi(target: { prototype: ApiClient }): void {
  installLabrastroApiMethods(target, labrastroClauseBindingApi);
}
