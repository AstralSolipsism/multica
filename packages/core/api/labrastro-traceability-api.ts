import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, installLabrastroApiMethods, parseRequiredResponse } from "./labrastro-api-helpers";
import { c4ReferenceSchema } from "./labrastro-c4-api";
import { IssueClauseBindingSchema } from "./labrastro-clause-binding-api";
import { reviewVerdictSchema } from "./labrastro-verdict-api";

const state = z.enum(["unregistered", "unverified", "verified", "needs_confirmation", "unknown"]).catch("unknown");
const revision = z.object({ page_slug: z.string(), revision_number: z.number(), section_anchor: z.string() });
const binding = IssueClauseBindingSchema.and(z.object({
  issue_identifier: z.string(),
  issue_title: z.string(),
  issue_status: z.string(),
  current_applicability: state,
  cells: z.object({ implementation: state, tests: state, review: state, qa: state }),
  patches: z.array(z.object({
    pull_request_id: z.string(), number: z.number(), html_url: z.string(), state: z.string(),
    head_sha: z.string(), base_sha: z.string(),
    boundary_status: z.enum(["no_model", "passed", "passed_with_unknowns", "violated", "unknown"]).catch("unknown"),
    c4_revision_number: z.number().optional(), stale_model: z.boolean().optional(),
  })).default([]),
  verdicts: z.array(reviewVerdictSchema.extend({ clause: revision })).default([]),
  receipts: z.array(z.object({
    id: z.string(), workflow_step: z.string(), snapshot_sha256: z.string(), clause: revision, omitted: z.boolean(),
  })).default([]),
  notes: z.array(z.object({ column: z.string(), comment_id: z.string(), reason: z.string() })).default([]),
}));
const matrix = z.object({
  items: z.array(z.object({
    clause_key: z.string(),
    current_applicability: state,
    components: z.array(c4ReferenceSchema).default([]),
    bindings: z.array(binding),
    revision_sources: z.array(z.object({
      issue_id: z.string(), issue_identifier: z.string(), issue_title: z.string(), revision_number: z.number(),
    })).default([]),
    historical_verifications: z.array(z.object({
      verdict_id: z.string(), issue_id: z.string(), stage_kind: z.string(), revision_number: z.number(), created_at: z.string(),
    })).default([]),
  })),
  restricted_cross_project_count: z.number().default(0),
});

export type TraceBinding = z.infer<typeof binding>;
export type TraceRow = z.infer<typeof matrix>["items"][number];

const traceabilityApi = {
  async getTraceability(this: ApiClient, wsId: string, projectId: string, clause: string, signal?: AbortSignal) {
    const endpoint = `/api/projects/${encodeURIComponent(projectId)}/baseline/traceability?${new URLSearchParams({ clause })}`;
    const raw = await clientFetch(this, endpoint, { headers: { "X-Workspace-ID": wsId, "X-Workspace-Slug": "" }, signal });
    return parseRequiredResponse<z.infer<typeof matrix>>(raw, matrix, endpoint);
  },
};

export type LabrastroTraceabilityApi = typeof traceabilityApi;
export function installLabrastroTraceabilityApi(target: { prototype: ApiClient }) {
  installLabrastroApiMethods(target, traceabilityApi);
}
