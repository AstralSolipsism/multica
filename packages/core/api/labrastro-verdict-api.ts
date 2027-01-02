import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, installLabrastroApiMethods, parseRequiredResponse } from "./labrastro-api-helpers";

const clause = z.object({
  clause_key: z.string(),
  revision_number: z.number(),
});

const reference = z.object({
  id: z.string(),
  kind: z.enum(["comment", "attachment", "unknown"]).catch("unknown"),
  revision: z.number().nullish(),
  test_passed: z.boolean().optional(),
  unavailable: z.boolean().optional(),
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
  evidence_refs: z.array(reference).default([]),
});

const attributed = reference.extend({
  verdict_id: z.string(), stage_kind: reviewVerdictSchema.shape.stage_kind, accepted: z.boolean(),
});

const execution = z.object({
  run_id: z.number(), attempt: z.number(), check_run_id: z.number(), commit_sha: z.string(),
  environment: z.record(z.string(), z.string()), report_ref: z.string(), frozen_at: z.string(),
  case_id: z.string(), started_at: z.string(), finished_at: z.string(), result: z.string(),
  scope: z.object({
    target_clause_version_id: z.string(), semantic_version_id: z.string(),
    contract_snapshot_sha256: z.string(), head_sha: z.string(), base_sha: z.string(),
  }),
});

export const testPatchSchema = z.object({
  pull_request_id: z.string(), number: z.number(), head_sha: z.string(), base_sha: z.string(),
  contract_snapshot_sha256: z.string().optional(),
  clause_versions: z.array(z.object({
    target_project_id: z.string(), clause_id: z.string(), target_clause_version_id: z.string(),
  })).nullish(),
  test_evidence: z.array(z.discriminatedUnion("source", [
    attributed.extend({ source: z.literal("reference") }),
    attributed.extend({ source: z.literal("review_attested"), actor_id: z.string(), actor_type: z.string() }),
    z.object({
      source: z.literal("ci"), accepted: z.boolean(), clause_id: z.string().optional(), clause_ref: z.string().optional(),
      component_fqn: z.string().optional(), test: z.string().optional(), required_job: z.string().optional(),
      reason: z.string().optional(), recovery_action: z.string().optional(), execution: execution.optional().catch(undefined),
      name: z.string().optional(), status: z.string().optional(), conclusion: z.string().optional(), snapshot_fetched_at: z.string().optional(),
      details_url: z.string().optional(), ordinal: z.number().optional(), c4_revision_id: z.string().optional(),
    }),
    z.object({ source: z.literal("unknown"), accepted: z.literal(false) }),
  ]).catch({ source: "unknown", accepted: false })).default([]),
});

const verdicts = z.object({
  patches: z.array(z.object({
    pull_request_id: z.string(), number: z.number(), head_sha: z.string().default(""), base_sha: z.string().default(""),
    state: z.string().optional(), repository: z.string().optional(),
  })),
  restricted_cross_project_count: z.number().default(0),
  items: z.array(reviewVerdictSchema.extend({
    contract_snapshot_sha256: z.string().optional(),
    clause_versions: z.array(clause),
    affected_clauses: z.array(clause),
    qa_record: z.object({ request_recheck: z.boolean().optional(), recheck_of: z.string().optional() }).nullish(),
    qa_recheck_restricted: z.boolean().optional(),
    reviewed_paths: z.array(z.string()).default([]),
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
