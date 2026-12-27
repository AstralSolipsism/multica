import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, installLabrastroApiMethods, parseConfirmedWrite } from "./labrastro-api-helpers";

const kind = z.enum(["rebind_unstarted", "notify_in_flight", "create_gap_issue"]);
export const impactActions = z.array(z.object({
  idempotency_key: z.string().min(1), action_kind: kind, ref: z.string(),
  issue_id: z.string().optional(), binding_id: z.string().optional(), component: z.string().optional(),
  no_thread: z.boolean().default(false),
}).transform(a => ({
  key: a.idempotency_key, kind: a.action_kind, ref: a.ref,
  issueId: a.issue_id, bindingId: a.binding_id, component: a.component, noThread: a.no_thread,
})).nullable().catch(null)).transform(items => items.filter(item => item !== null));

const target = z.object({
  idempotency_key: z.string().min(1), target_issue_id: z.string().min(1), identifier: z.string().min(1),
});
export const impactReceipt = target.extend({
  action_kind: kind.or(z.literal("unknown")).catch("unknown"),
  replayed: z.boolean(), comment_id: z.string().min(1).optional(),
}).transform(item => ({
  key: item.idempotency_key, kind: item.action_kind, issueId: item.target_issue_id,
  identifier: item.identifier, replayed: item.replayed, commentId: item.comment_id,
}));
const skipped = z.object({ action_index: z.number().int().nonnegative() });
const skippedAction = z.discriminatedUnion("status", [
  skipped.extend({ status: z.literal("inapplicable") }),
  skipped.extend({
    ...target.shape, status: z.literal("undelivered"), action_kind: z.literal("notify_in_flight"),
    reason: z.literal("no_thread"), recovery_action: z.literal("open_or_reopen_discussion_then_retry"),
  }),
]);
const result = z.object({
  results: z.array(impactReceipt), skipped: z.number().int().nonnegative(), no_thread: z.number().int().nonnegative().default(0),
  skipped_actions: z.array(skippedAction).optional(),
}).transform(({ results, skipped, no_thread, skipped_actions }) => ({
  results, skipped, noThread: no_thread, skippedActions: skipped_actions,
}));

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
    return parseConfirmedWrite(raw, result, endpoint, ({ results, skipped, noThread, skippedActions }) => {
      if (results.length + skipped !== plan.actions.length || !results.every(item => requested.delete(item.key))) return false;
      if (!skippedActions) return noThread <= skipped;
      return skippedActions.length === skipped && skippedActions.filter(item => item.status === "undelivered").length === noThread &&
        skippedActions.every(item => {
          const key = plan.actions[item.action_index]?.key;
          return !!key && requested.delete(key) && (item.status === "inapplicable" || key === item.idempotency_key);
        });
    });
  },
};

export type LabrastroImpactApplyApi = typeof impactApplyApi;
export function installLabrastroImpactApplyApi(target: { prototype: ApiClient }) {
  installLabrastroApiMethods(target, impactApplyApi);
}
