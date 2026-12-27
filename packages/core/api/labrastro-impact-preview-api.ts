import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, installLabrastroApiMethods, parseRequiredResponse } from "./labrastro-api-helpers";
import { c4ReferenceSchema, edgeChange, elementChange } from "./labrastro-c4-api";
import { impactActions, impactReceipt } from "./labrastro-impact-apply-api";

export type ImpactRequest = {
  page_slug: string;
  section?: string;
  clause_id?: string;
  issue_id?: string;
  component_fqn?: string;
  edge_source?: string;
  edge_target?: string;
  from_revision?: number;
  to_revision?: number;
  base_revision_number?: number;
  draft_markdown?: string;
  edit_kind_hint?: string;
};

const path = z.array(z.string());
const issue = z.object({
  issue_id: z.string(), identifier: z.string(), title: z.string(), status: z.string(), status_category: z.string(),
  links: z.array(z.object({
    path, origin: z.string(), clause_id: z.string().optional(), binding_id: z.string().optional(),
    relation_kind: z.enum(["changes", "follows", "verifies"]).optional().catch(undefined),
    basis_revision: z.number().optional(), target_revision: z.number().optional(),
    target_clause_version_id: z.string().optional(), current_applicability: z.string().optional(),
    patches: z.array(z.object({ pull_request_id: z.string(), number: z.number(), html_url: z.string() })).default([]),
  })),
});
const preview = z.object({
  page_slug: z.string(), from_revision: z.number(), to_revision: z.number(), source_revision_id: z.string().optional(),
  basis_revision_id: z.string().optional(), actions: impactActions.default([]),
  recorded_actions: z.array(impactReceipt).default([]),
  outcome: z.enum(["affected", "confirmed_no_impact", "no_links_found", "insufficient_coverage"]).catch("insufficient_coverage"),
  semantic_changes: z.array(z.object({
    kind: z.string(), ref: z.string(), clause_id: z.string().optional(), lineage: path.default([]),
    operation: z.string(), edit_kind: z.string().optional(), element: elementChange.optional(), edge: edgeChange.optional(),
  })),
  paths: z.array(path).default([]),
  in_flight_issues: z.array(issue),
  historical_issues: z.array(issue),
  existing_implementations: z.array(c4ReferenceSchema.pick({
    page_slug: true, revision_number: true, fqn: true, title: true, paths: true,
  }).extend({ path })),
  verification_entries: z.array(z.object({ component_fqn: z.string(), entry: z.string(), path })),
  uncertainties: z.object({
    restricted_cross_project_count: z.number(), pagination_truncated: z.boolean(),
    unmapped_paths: path.default([]), unregistered: path.default([]),
  }),
});

export type ImpactPreview = z.infer<typeof preview>;

const impactApi = {
  async previewWikiImpact(this: ApiClient, wsId: string, projectId: string, request: ImpactRequest, signal: AbortSignal) {
    const endpoint = `/api/projects/${encodeURIComponent(projectId)}/baseline/impact-preview`;
    const raw = await clientFetch(this, endpoint, {
      method: "POST", headers: { "X-Workspace-ID": wsId, "X-Workspace-Slug": "" }, signal, body: JSON.stringify(request),
    });
    return parseRequiredResponse<ImpactPreview>(raw, preview, endpoint);
  },
};

export type LabrastroImpactPreviewApi = typeof impactApi;
export function installLabrastroImpactPreviewApi(target: { prototype: ApiClient }) {
  installLabrastroApiMethods(target, impactApi);
}
