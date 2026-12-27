import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, installLabrastroApiMethods, parseRequiredResponse } from "./labrastro-api-helpers";

const clause = z.object({
  clause_key: z.string(),
  revision_number: z.number(),
});

export const reviewVerdictSchema = z.object({
  id: z.string(),
  pull_request_id: z.string(),
  stage_kind: z.enum(["admission", "primary_review", "re_review", "qa", "unknown"]).catch("unknown"),
  verdict: z.enum(["approved", "changes_requested", "exempted", "blocked", "unknown"]).catch("unknown"),
  validity: z.enum(["valid", "stale_patch", "stale_contract", "missing", "unknown"]).catch("unknown"),
  latest: z.boolean(),
  source_mismatch: z.boolean().optional(),
  historical: z.boolean().default(false),
  head_sha: z.string(),
  base_sha: z.string(),
  created_at: z.string(),
  summary: z.string().default(""),
  evidence_refs: z.array(z.object({
    id: z.string(),
    kind: z.enum(["comment", "attachment", "unknown"]).catch("unknown"),
    revision: z.number().nullish(),
    test_passed: z.boolean().optional(),
    unavailable: z.boolean().optional(),
  })).default([]),
});

const verdicts = z.object({
  patches: z.array(z.object({ pull_request_id: z.string(), number: z.number(), head_sha: z.string().default(""), base_sha: z.string().default("") })),
  restricted_cross_project_count: z.number().default(0),
  items: z.array(reviewVerdictSchema.extend({
    clause_versions: z.array(clause),
    affected_clauses: z.array(clause),
    affected_components: z.array(z.string()).default([]),
    incremental_recheck_paths: z.array(z.string()),
    scope_incomplete: z.boolean().default(false),
  })),
});

const verdictApi = {
  async getIssueReviewVerdicts(this: ApiClient, wsId: string, issueId: string) {
    const endpoint = `/api/issues/${encodeURIComponent(issueId)}/verdicts`;
    const raw = await clientFetch<unknown>(this, endpoint, {
      headers: { "X-Workspace-ID": wsId, "X-Workspace-Slug": "" },
    });
    return parseRequiredResponse<z.infer<typeof verdicts>>(raw, verdicts, `GET ${endpoint}`);
  },
};

export type LabrastroVerdictApi = typeof verdictApi;
export function installLabrastroVerdictApi(target: { prototype: ApiClient }) {
  installLabrastroApiMethods(target, verdictApi);
}
