import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, installLabrastroApiMethods, parseRequiredResponse } from "./labrastro-api-helpers";

const text = z.string().trim().min(1);
const list = <T extends z.ZodType>(item: T) => z.array(item).nullish().transform(items => items ?? []);
const strings = list(text);
const optionalText = z.string().nullish();
const value = z.union([z.string(), z.number(), z.boolean()]);
const discussion = z.object({
  sources: z.array(text).min(1), question: text, context: strings,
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
  origin, schema: optionalText, policies: strings, policy: optionalText, required_lanes: strings,
  spec_sha256: z.string(), event_sha256: z.string(), diagnostics: list(z.unknown()),
});
const receipt = z.object({
  check_id: text, scene: z.enum(["investigation", "delivery", "unknown"]).catch("unknown"),
  phase: z.enum(["pending_confirmation", "queued", "running", "finished", "denied", "cancelled", "unknown"]).catch("unknown"),
  input_sha256: text, can_confirm: z.boolean().catch(false),
  budget: z.object({ scope: z.unknown(), requested: z.unknown(), exceeded: strings }).nullish(),
  reason: optionalText, recovery_action: optionalText,
});
const page = z.object({ items: list(receipt), next_cursor: optionalText });
const finding = z.object({
  lane: z.enum(["implementation", "design", "unknown"]).catch("unknown"), policy: optionalText, trace_id: z.string().nullish().transform(id => id ?? ""),
  source: z.enum(["observed", "derived", "injected", "unknown"]).catch("unknown"),
  status: z.enum(["unverified", "counterexample", "in_scope_pass", "mismatch"]).catch("unverified"),
  scope: z.unknown(), omissions: strings, reason: optionalText, recovery_action: optionalText,
  first_diff: z.object({ step: z.number(), event: text, expected: z.unknown(), actual: z.unknown() }).nullish(),
});
const result = z.object({
  id: text, attempt: z.number(), reused_result_id: optionalText, tools: z.unknown(),
  evaluations: z.unknown(), observations: z.unknown(), findings: list(finding),
});
const report = z.object({
  receipt, contract: model.pick({ origin: true, schema: true, policy: true, spec_sha256: true, event_sha256: true })
    .extend({ contract_snapshot_sha256: optionalText }),
  patch: z.object({ commit_sha: text, head_sha: optionalText, base_sha: optionalText }).nullish(),
  results: list(result), validity: strings, recovery_action: optionalText,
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
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filter)) {
      if (value) params.set(key, value);
    }
    return request(this, wsId, project, params.size ? "checks?" + params : "checks", page, { signal });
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
