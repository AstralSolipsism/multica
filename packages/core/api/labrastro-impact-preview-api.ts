import { z } from "zod";
import { ApprovalReceiptSchema, type ClauseApproval } from "./labrastro-engineering-schemas";
import type { ApiClient } from "./client";
import { clientFetch, installLabrastroApiMethods, parseConfirmedWrite, parseRequiredResponse } from "./labrastro-api-helpers";
import { c4ReferenceSchema, edgeChange, elementChange } from "./labrastro-c4-api";

export type ImpactRequest = Partial<ClauseApproval> & {
  page_slug: string;
  proposal_id?: string;
  section?: string;
  clause_id?: string;
  issue_id?: string;
  component_fqn?: string;
  edge_source?: string;
  edge_target?: string;
  from_revision?: number;
  to_revision?: number;
  base_revision_number?: number;
  draft_markdown?: string;
  edit_kind_hint?: string;
};

const kind = z.enum(["rebind_unstarted", "notify_in_flight", "create_gap_issue"]);
const impactActions = z.array(z.object({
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
const impactReceipt = target.extend({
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
  approvals: z.array(ApprovalReceiptSchema).optional().catch(undefined),
  results: z.array(impactReceipt), skipped: z.number().int().nonnegative(), no_thread: z.number().int().nonnegative().default(0),
  skipped_actions: z.array(skippedAction).optional(),
}).transform(({ approvals, results, skipped, no_thread, skipped_actions }) => ({
  approvals, results, skipped, noThread: no_thread, skippedActions: skipped_actions,
}));

export type ImpactPlan = {
  sourceRevisionId: string;
  basisRevisionId: string;
  actions: { key: string; title?: string }[];
};

const path = z.array(z.string());
const issue = z.object({
  issue_id: z.string(), identifier: z.string(), title: z.string(), status: z.string(), status_category: z.string(),
  links: z.array(z.object({
    path, origin: z.string(), clause_id: z.string().optional(), binding_id: z.string().optional(),
    relation_kind: z.enum(["changes", "follows", "verifies"]).optional().catch(undefined),
    basis_revision: z.number().optional(), target_revision: z.number().optional(),
    target_clause_version_id: z.string().optional(), current_applicability: z.string().optional(),
    patches: z.array(z.object({ pull_request_id: z.string(), number: z.number(), html_url: z.string() })).default([]),
  })),
});
const preview = z.object({
  approvals: z.array(ApprovalReceiptSchema).optional().catch(undefined),
  page_slug: z.string(), from_revision: z.number(), to_revision: z.number(), source_revision_id: z.string().optional(),
  basis_revision_id: z.string().optional(), actions: impactActions.default([]),
  recorded_actions: z.array(impactReceipt).default([]),
  outcome: z.enum(["affected", "confirmed_no_impact", "no_links_found", "insufficient_coverage"]).catch("insufficient_coverage"),
  semantic_changes: z.array(z.object({
    kind: z.string(), ref: z.string(), clause_id: z.string().optional(), lineage: path.default([]),
    operation: z.string(), edit_kind: z.string().optional(), element: elementChange.optional(), edge: edgeChange.optional(),
  })),
  paths: z.array(path).default([]),
  in_flight_issues: z.array(issue),
  historical_issues: z.array(issue),
  existing_implementations: z.array(c4ReferenceSchema.pick({
    page_slug: true, revision_number: true, fqn: true, title: true, paths: true,
  }).extend({ path })),
  verification_entries: z.array(z.object({ component_fqn: z.string(), entry: z.string(), path })),
  uncertainties: z.object({
    restricted_cross_project_count: z.number(), pagination_truncated: z.boolean(),
    unmapped_paths: path.default([]), unregistered: path.default([]),
  }),
});

export type ImpactPreview = z.infer<typeof preview>;

const impactApi = {
  async previewWikiImpact(this: ApiClient, wsId: string, projectId: string, request: ImpactRequest, signal: AbortSignal) {
    const endpoint = `/api/projects/${encodeURIComponent(projectId)}/baseline/impact-preview`;
    const raw = await clientFetch(this, endpoint, {
      method: "POST", headers: { "X-Workspace-ID": wsId, "X-Workspace-Slug": "" }, signal, body: JSON.stringify(request),
    });
    return parseRequiredResponse<ImpactPreview>(raw, preview, endpoint);
  },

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

export type LabrastroImpactPreviewApi = typeof impactApi;
export function installLabrastroImpactPreviewApi(target: { prototype: ApiClient }) {
  installLabrastroApiMethods(target, impactApi);
}
