import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, parseRequiredResponse } from "./labrastro-api-helpers";

const finding = z.object({
  kind: z.enum(["allowed", "forbidden", "unknown", "uncovered"]).catch("unknown"),
  file: z.string(),
  line: z.number().optional(),
  column: z.number().optional(),
  source: z.string().optional(),
  target: z.string().optional(),
  dependency: z.string().optional(),
  missing_basis: z.string().optional(),
  recovery_action: z.string().optional(),
  rule: z.enum([
    "missing_directed_relation", "unresolved_dependency", "missing_path", "missing_module",
    "missing_repository", "invalid_boundary_scope",
    "incomplete_analysis", "missing_test_declaration", "unverified_test", "no_changed_files", "other",
  ]).catch("other"),
});

export const boundaryStatus = z.enum([
  "missing", "no_model", "not_applicable", "passed", "passed_with_unknowns", "violated", "unknown",
]).catch("unknown");

const comparison = z.object({
  id: z.string().nullish(),
  status: boundaryStatus,
  boundary_scope: z.object({
    repository: z.string().optional(),
    reason: z.enum(["repository_out_of_scope", "paths_out_of_scope"]).optional().catch(undefined),
    excluded_paths: z.array(z.string()).default([]),
  }).optional(),
  head_sha: z.string(),
  base_sha: z.string().default(""),
  pull_request_id: z.string().nullish(),
  pr_number: z.number().optional(),
  missing_basis: z.string().optional(),
  recovery_action: z.string().optional(),
  c4_page_slug: z.string(),
  c4_revision_number: z.number(),
  c4_revision_id: z.string().nullish(),
  stale_patch: z.boolean().default(false),
  stale_model: z.boolean().default(false),
  allowed_count: z.number(),
  forbidden_count: z.number(),
  unknown_count: z.number(),
  uncovered_count: z.number(),
  findings: z.array(finding),
  changed_paths: z.array(z.string()).nullish(),
});

export type BoundaryComparison = z.infer<typeof comparison>;

const candidate = z.object({
  clause_id: z.string(),
  clause_version_id: z.string(),
  clause_key: z.string(),
  target_project_id: z.string(),
  title: z.string().optional(),
  page_slug: z.string(),
  section_anchor: z.string(),
  revision_number: z.number(),
  hits: z.array(z.object({
    pull_request_id: z.string(),
    pr_number: z.number(),
    head_sha: z.string(),
    base_sha: z.string(),
    c4_revision_id: z.string(),
    path: z.string(),
    component_fqn: z.string(),
    c4_page_slug: z.string(),
    c4_revision_number: z.number(),
  })),
});

const report = comparison.extend({
  binding_candidates: z.array(candidate).default([]),
  additional_reports: z.array(comparison).default([]),
});

export const labrastroBoundaryCheckApi = {
  async getIssueBoundaryCheck(this: ApiClient, wsId: string, issueId: string) {
    const endpoint = `/api/issues/${encodeURIComponent(issueId)}/boundary-checks`;
    const raw = await clientFetch<unknown>(this, endpoint, {
      headers: { "X-Workspace-ID": wsId, "X-Workspace-Slug": "" },
    });
    return raw === null ? null : parseRequiredResponse<z.infer<typeof report>>(raw, report, `GET ${endpoint}`);
  },
};
