import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, installLabrastroApiMethods, parseConfirmedWrite } from "./labrastro-api-helpers";

const kind = z.enum(["rebind_unstarted", "notify_in_flight", "create_gap_issue"]);
export const impactActions = z.array(z.object({
  idempotency_key: z.string().min(1), action_kind: kind, ref: z.string(),
  issue_id: z.string().optional(), binding_id: z.string().optional(), component: z.string().optional(),
}).transform(a => ({
  key: a.idempotency_key, kind: a.action_kind, ref: a.ref,
  issueId: a.issue_id, bindingId: a.binding_id, component: a.component,
})).nullable().catch(null)).transform(items => items.filter(item => item !== null));

const receipt = z.object({
  idempotency_key: z.string(), action_kind: kind.or(z.literal("unknown")).catch("unknown"),
  target_issue_id: z.string().min(1), identifier: z.string().min(1), replayed: z.boolean(),
}).transform(item => ({
  key: item.idempotency_key, kind: item.action_kind, issueId: item.target_issue_id,
  identifier: item.identifier, replayed: item.replayed,
}));
const result = z.object({
  results: z.array(receipt), skipped: z.number().int().nonnegative(), no_thread: z.number().int().nonnegative().default(0),
}).transform(({ results, skipped, no_thread }) => ({ results, skipped, noThread: no_thread }));

export type ImpactPlan = {
  sourceRevisionId: string;
  basisRevisionId: string;
  actions: { key: string; title?: string }[];
};

const impactApplyApi = {
  async applyWikiImpact(this: ApiClient, wsId: string, projectId: string, plan: ImpactPlan) {
    const endpoint = `/api/projects/${encodeURIComponent(projectId)}/baseline/impact-apply`;
    const raw = await clientFetch(this, endpoint, {
      method: "POST", headers: { "X-Workspace-ID": wsId, "X-Workspace-Slug": "" },
      body: JSON.stringify({
        source_revision_id: plan.sourceRevisionId, basis_revision_id: plan.basisRevisionId,
        actions: plan.actions.map(({ key, title }) => ({ idempotency_key: key, title })),
      }),
    });
    const requested = new Set(plan.actions.map(action => action.key));
    return parseConfirmedWrite(raw, result, endpoint, value =>
      value.noThread <= value.skipped && value.results.length + value.skipped === plan.actions.length &&
      value.results.every(item => requested.delete(item.key)));
  },
};

export type LabrastroImpactApplyApi = typeof impactApplyApi;
export function installLabrastroImpactApplyApi(target: { prototype: ApiClient }) {
  installLabrastroApiMethods(target, impactApplyApi);
}
