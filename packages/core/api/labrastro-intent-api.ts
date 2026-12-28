import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, installLabrastroApiMethods, parseRequiredResponse } from "./labrastro-api-helpers";

const text = z.string().trim().min(1);
const strings = z.array(text);
const value = z.union([z.string(), z.number(), z.boolean()]);
const discussion = z.object({
  sources: strings.min(1), question: text, context: strings,
  options: z.array(z.object({ id: text, label: text, benefit: text, cost: text })).min(2),
  scenarios: z.array(z.object({
    id: text, label: text, source: text,
    values: z.union([z.array(value), z.record(z.string(), value)]),
  })).min(1),
  test_gap: text, open_points: strings, check_ids: strings,
});
const answer = z.object({ schema: z.literal("intent.v1"), discussion });

export type IntentDiscussion = z.infer<typeof discussion>;
export function parseIntentDiscussion(body: string) {
  try {
    return answer.safeParse(JSON.parse(body)).data?.discussion;
  } catch {
    return undefined;
  }
}

const origin = z.object({ page_slug: text, section: text, revision_number: z.number(), clause_id: text });
const model = z.object({
  origin, policies: strings, policy: text.nullable(), required_lanes: strings,
  spec_sha256: z.string(), event_sha256: z.string(), diagnostics: z.array(z.unknown()),
});
const receipt = z.object({
  check_id: text, scene: z.enum(["investigation", "delivery"]),
  phase: z.enum(["pending_confirmation", "queued", "running", "finished", "denied", "cancelled", "unknown"]).catch("unknown"),
  input_sha256: text, can_confirm: z.boolean().catch(false),
  budget: z.object({ scope: z.unknown(), requested: z.unknown(), exceeded: strings.default([]) }).nullish(),
  reason: z.string().optional(), recovery_action: z.string().optional(),
});
const page = z.object({ items: z.array(receipt), next_cursor: z.string().optional() });
const finding = z.object({
  lane: z.enum(["implementation", "design"]), policy: text.nullish(), trace_id: z.string(),
  source: z.enum(["observed", "derived", "injected"]),
  status: z.enum(["unverified", "counterexample", "in_scope_pass", "mismatch"]).catch("unverified"),
  scope: z.unknown(), omissions: strings.nullish(), reason: z.string().optional(), recovery_action: z.string().optional(),
  first_diff: z.object({ step: z.number(), event: text, expected: z.unknown(), actual: z.unknown() }).nullish(),
});
const result = z.object({
  id: text, attempt: z.number(), reused_result_id: text.nullish(), tools: z.unknown(),
  evaluations: z.unknown(), observations: z.unknown(), findings: z.array(finding),
});
const report = z.object({
  receipt, contract: model.pick({ origin: true, policy: true, spec_sha256: true, event_sha256: true })
    .extend({ contract_snapshot_sha256: text.optional() }),
  patch: z.object({ commit_sha: text, head_sha: text.optional(), base_sha: text.optional() }).nullish(),
  results: z.array(result), validity: strings, recovery_action: text.optional(),
});

export type IntentReceipt = z.infer<typeof receipt>;
export type IntentReport = z.infer<typeof report>;
export type IntentTarget = { page_slug: string; section: string; to_revision: number };
export type IntentFilter = { clause_id?: string; task_id?: string; issue_id?: string; cursor?: string };
export type IntentConfirmation = { action: "approve" | "deny"; input_sha256: string };

async function request<T>(client: ApiClient, wsId: string, project: string, path: string, schema: z.ZodType<T>,
  init: RequestInit) {
  const endpoint = `/api/projects/${encodeURIComponent(project)}/baseline/intent-${path}`;
  const raw = await clientFetch(client, endpoint, { ...init, headers: { "X-Workspace-ID": wsId, "X-Workspace-Slug": "" } });
  return parseRequiredResponse<T>(raw, schema, endpoint);
}

const methods = {
  getIntentModel(this: ApiClient, wsId: string, project: string, target: IntentTarget, signal: AbortSignal) {
    const params = new URLSearchParams({ page: target.page_slug, section: target.section, revision: String(target.to_revision) });
    return request(this, wsId, project, `model?${params}`, model, { signal });
  },
  listIntentChecks(this: ApiClient, wsId: string, project: string, filter: IntentFilter, signal: AbortSignal) {
    return request(this, wsId, project, "checks?" + new URLSearchParams(filter), page, { signal });
  },
  getIntentCheck(this: ApiClient, wsId: string, project: string, id: string, signal: AbortSignal) {
    return request(this, wsId, project, "checks/" + encodeURIComponent(id),
      report.refine(r => r.receipt.check_id === id), { signal });
  },
  confirmIntentCheck(this: ApiClient, wsId: string, project: string, id: string, input: IntentConfirmation) {
    return request(this, wsId, project, "checks/" + encodeURIComponent(id) + "/confirm",
      receipt.refine(r => r.check_id === id && r.input_sha256 === input.input_sha256),
      { method: "POST", body: JSON.stringify(input) });
  },
};

export type LabrastroIntentApi = typeof methods;
export function installLabrastroIntentApi(target: { prototype: ApiClient }) {
  installLabrastroApiMethods(target, methods);
}
