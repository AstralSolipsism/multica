import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, parseRequiredResponse } from "./labrastro-api-helpers";

const finding = z.object({
  kind: z.enum(["allowed", "forbidden", "unknown", "uncovered"]).catch("unknown"),
  file: z.string(),
  line: z.number().optional(),
  source: z.string().optional(),
  target: z.string().optional(),
  dependency: z.string().optional(),
  rule: z.enum([
    "missing_directed_relation", "unresolved_dependency", "missing_path", "missing_module",
    "incomplete_analysis", "missing_test_declaration", "unverified_test", "no_changed_files", "other",
  ]).catch("other"),
});

const report = z.object({
  status: z.enum(["no_model", "passed", "passed_with_unknowns", "violated", "unknown"]).catch("unknown"),
  head_sha: z.string(),
  base_sha: z.string().default(""),
  pull_request_id: z.string().nullish(),
  c4_page_slug: z.string(),
  c4_revision_number: z.number(),
  stale_patch: z.boolean().default(false),
  stale_model: z.boolean().default(false),
  allowed_count: z.number(),
  forbidden_count: z.number(),
  unknown_count: z.number(),
  uncovered_count: z.number(),
  findings: z.array(finding),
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
