import { z } from "zod";
import type { ApiClient } from "./client";
import { testPatchSchema } from "./labrastro-verdict-api";
import { boundaryStatus } from "./labrastro-boundary-check-api";
import { ApiError, errorCode } from "./errors";
import { clientFetch, parseConfirmedWrite, parseRequiredResponse } from "./labrastro-api-helpers";

const mode = z.enum(["off", "observe", "warn", "enforce"]);
const policy = z.object({
  release_gate_mode: mode,
  require_review: z.boolean(),
  require_qa: z.boolean(),
  require_tests: z.boolean(),
  require_boundary: z.boolean(),
  require_decisions: z.boolean(),
});
export type ReleasePolicy = z.infer<typeof policy>;

const decision = z.object({
  release_gate_mode: mode,
  allowed: z.boolean(),
  patches: z.array(testPatchSchema).default([]),
  missing_items: z.array(z.object({ code: z.string(), detail: z.string(), recovery_action: z.string() })),
  platform_merge_boundary_notice: z.string(),
});
export type ReleaseCheck = z.infer<typeof decision>;
const history = z.array(decision.omit({ platform_merge_boundary_notice: true }).extend({
  operation: z.string(),
  created_at: z.string(),
  pull_request_id: z.string().nullable(),
  head_sha: z.string(),
  base_sha: z.string(),
  patches: z.array(testPatchSchema.extend({
    check_id: z.string().optional(),
    boundary_status: z.union([z.literal("stale_patch"), boundaryStatus]).optional(),
  })).default([]),
}));
export type ReleaseTarget = { target_status: string } |
  { pull_request_id: string; expected_head_sha: string; expected_base_sha: string };

const headers = (wsId: string) => ({ "X-Workspace-ID": wsId, "X-Workspace-Slug": "" });

export const labrastroReleaseGateApi = {
  async releasePolicy(this: ApiClient, wsId: string, projectId: string, update?: Partial<ReleasePolicy>) {
    const endpoint = `/api/projects/${encodeURIComponent(projectId)}/engineering/release-policy`;
    const raw = await clientFetch<unknown>(this, endpoint, {
      headers: headers(wsId), method: update ? "PATCH" : "GET", body: JSON.stringify(update),
    });
    if (!update) return parseRequiredResponse<ReleasePolicy>(raw, policy, `GET ${endpoint}`);
    return parseConfirmedWrite(raw, policy, `PATCH ${endpoint}`, (saved) =>
      (Object.keys(update) as (keyof ReleasePolicy)[]).every(key => saved[key] === update[key]));
  },

  async getIssueReleaseHistory(this: ApiClient, wsId: string, issueId: string) {
    const endpoint = `/api/issues/${encodeURIComponent(issueId)}/release-check?history=true`;
    const raw = await clientFetch<unknown>(this, endpoint, { headers: headers(wsId), cache: "no-store" });
    return parseRequiredResponse<z.infer<typeof history>>(raw, history, `GET ${endpoint}`);
  },

  async checkIssueRelease(this: ApiClient, wsId: string, issueId: string, target: ReleaseTarget, preview = false) {
    const endpoint = `/api/issues/${encodeURIComponent(issueId)}/release-check`;
    let raw: unknown;
    try {
      raw = preview
        ? await clientFetch(this, `${endpoint}?${new URLSearchParams(target)}`, { headers: headers(wsId), cache: "no-store" })
        : await clientFetch(this, endpoint, { headers: headers(wsId), method: "POST", body: JSON.stringify(target) });
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 409 || errorCode(err) !== "release_gate_blocked") throw err;
      raw = err.body;
    }
    return parseRequiredResponse<ReleaseCheck>(raw, decision, `${preview ? "GET" : "POST"} ${endpoint}`);
  },
};

const writeResult = z.object({ identifier: z.string().optional(), release_check: decision.optional() });
const writeResponse = writeResult.extend({ results: z.array(writeResult).optional() });

// A normal update can succeed with a warning, including individual items
// in a partial batch. A rejected single write uses the API error channel.
export function releaseWarnings(data: unknown) {
  const result = writeResponse.safeParse(data);
  if (!result.success) return [];
  return (result.data.results ?? [result.data]).flatMap(({ identifier, release_check }) =>
    release_check?.release_gate_mode === "warn"
      ? release_check.missing_items.map(item => ({ ...item, identifier }))
      : []);
}
