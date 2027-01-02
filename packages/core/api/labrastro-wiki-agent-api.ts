import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, installLabrastroApiMethods, parseRequiredResponse } from "./labrastro-api-helpers";
import { ApprovalReceiptSchema, type ClauseApproval } from "./labrastro-engineering-schemas";
import type { ImpactRequest } from "./labrastro-impact-preview-api";

const turn = z.object({
  id: z.string(), input_id: z.string().optional(), question: z.string(), status: z.string(), answer: z.string().default(""),
  sources: z.array(z.string().min(1)).min(1), check: z.boolean().default(false),
  created_at: z.string(), attempt: z.number().default(1),
});

const settings = z.object({
  wiki_agent_id: z.string().nullable(), binding_epoch: z.number(),
  can_manage: z.boolean().default(false), fact_sync_scope: z.array(z.string()).default([]),
  checkin_enabled: z.boolean().default(false), checkin_interval_seconds: z.number().default(14400),
  failures: z.number().default(0), needs_attention: z.boolean().default(false),
  last_checked_at: z.string().nullish(), check_task_id: z.string().nullish(), turns: z.array(turn).default([]),
});
const proposal = z.object({
  task_id: z.string().optional(),
  id: z.string(), status: z.string(), page_slug: z.string(), section: z.string(),
  base_revision_number: z.number(), reason: z.string(), content_markdown: z.string(),
});
type PageQuestion = ImpactRequest & {
  intent_proposal?: { binding_epoch: number; content_markdown: string; reason: string };
};
export type WikiQuestion = { question: string; binding_epoch?: number } &
  (PageQuestion | { page_slug?: never; intent_proposal?: never });
export type WikiAgent = z.infer<typeof settings>;
export type WikiTurn = z.infer<typeof turn>;
export type WikiProposal = z.infer<typeof proposal>;
export type WikiDecision = (
  | { decision: "rejected" | "effective" }
  | ({ decision: "approved_pending" } & ClauseApproval)
) & { replaces_pending_version_id?: string };
export type WikiSettings = Pick<WikiAgent, "binding_epoch"> & { base_fact_sync_scope?: string[] } & Partial<
  Pick<WikiAgent, "wiki_agent_id" | "fact_sync_scope" | "checkin_enabled" | "checkin_interval_seconds">
>;

function endpoint(projectId: string) {
  return `/api/projects/${encodeURIComponent(projectId)}/wiki-agent`;
}
function headers(wsId: string) {
  return { "X-Workspace-ID": wsId, "X-Workspace-Slug": "" };
}
const methods = {
  async getWikiAgent(this: ApiClient, wsId: string, projectId: string, signal: AbortSignal, filter?: string | { checkInput: string }) {
    const query = typeof filter === "object" ? "?check_input=" + encodeURIComponent(filter.checkInput)
      : filter ? "?before=" + encodeURIComponent(filter) : "";
    const path = endpoint(projectId) + query;
    const raw = await clientFetch(this, path, { headers: headers(wsId), signal });
    return parseRequiredResponse<WikiAgent>(raw, settings, path);
  },
  async setWikiAgent(this: ApiClient, wsId: string, projectId: string, input: WikiSettings) {
    const path = endpoint(projectId);
    const raw = await clientFetch(this, path, { method: "PATCH", headers: headers(wsId), body: JSON.stringify(input) });
    return parseRequiredResponse<WikiAgent>(raw, settings, path);
  },
  async askWikiAgent(this: ApiClient, wsId: string, projectId: string, input: WikiQuestion) {
    const path = endpoint(projectId) + "/sessions";
    const raw = await clientFetch(this, path, { method: "POST", headers: headers(wsId), body: JSON.stringify(input) });
    return parseRequiredResponse<{ task_id: string }>(raw, z.object({ task_id: z.string().min(1) }), path);
  },
  async wikiAgentProposals(this: ApiClient, wsId: string, projectId: string, signal: AbortSignal) {
    const path = endpoint(projectId) + "/proposals";
    const raw = await clientFetch(this, path, { headers: headers(wsId), signal });
    return parseRequiredResponse<WikiProposal[]>(raw, z.array(proposal), path);
  },
  async decideWikiProposal(this: ApiClient, wsId: string, projectId: string, id: string, input: WikiDecision) {
    const path = endpoint(projectId) + "/proposals/" + encodeURIComponent(id) + "/decide";
    const raw = await clientFetch(this, path, { method: "POST", headers: headers(wsId), body: JSON.stringify(input) });
    const receipt = z.object({ id: z.literal(id), approvals: z.array(ApprovalReceiptSchema).optional().catch(undefined) });
    return parseRequiredResponse<z.infer<typeof receipt>>(raw, receipt, path);
  },
};

export type LabrastroWikiAgentApi = typeof methods;
export function installLabrastroWikiAgentApi(target: { prototype: ApiClient }) {
  installLabrastroApiMethods(target, methods);
}
