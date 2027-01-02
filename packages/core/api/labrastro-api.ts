import { installLabrastroEngineeringApi, type LabrastroEngineeringApi } from "./labrastro-engineering-api";
import { installLabrastroTraceabilityApi, type LabrastroTraceabilityApi } from "./labrastro-traceability-api";
import { installLabrastroIntentApi, type LabrastroIntentApi } from "./labrastro-intent-api";
import { installLabrastroWikiAgentApi, type LabrastroWikiAgentApi } from "./labrastro-wiki-agent-api";
import { installLabrastroWikiChecksApi, type LabrastroWikiChecksApi } from "./labrastro-wiki-checks-api";
import { installLabrastroImpactPreviewApi, type LabrastroImpactPreviewApi } from "./labrastro-impact-preview-api";
import { installLabrastroVerdictApi, type LabrastroVerdictApi } from "./labrastro-verdict-api";
import { installLabrastroClauseBindingApi, type LabrastroClauseBindingApi } from "./labrastro-clause-binding-api";
import { installLabrastroAgentFolderApi, type LabrastroAgentFolderApi } from "./labrastro-agent-folder-api";
import type { ApiClient, ApiError } from "./client";
import { installLabrastroSkillApi, type LabrastroSkillApi } from "./labrastro-skill-api";
import { installLabrastroMessageDeliveryApi, type LabrastroMessageDeliveryApi } from "./labrastro-message-delivery-api";
import { installLabrastroLarkApi, type LabrastroLarkApi } from "./labrastro-lark-api";
import { installLabrastroQuotaApi, type LabrastroQuotaApi } from "./labrastro-quota-api";
import { installLabrastroYskApi, type LabrastroYskApi } from "./labrastro-ysk-api";
import { installLabrastroInspirationApi, type LabrastroInspirationApi } from "./labrastro-inspiration-api";
import { clientFetch, installLabrastroApiError, installLabrastroApiMethods, installLabrastroApiOverrides } from "./labrastro-api-helpers";
import { parseWithFallback } from "./schema";
import { z } from "zod";
import {
  EMPTY_CHAT_SESSION,
  EMPTY_INBOX_ITEMS,
  EMPTY_SEARCH_ISSUES_RESPONSE,
  ChatSessionSchema,
  InboxItemListSchema,
  SearchIssuesResponseSchema,
  SendChatMessageResponseSchema,
} from "./schemas";
import { EMPTY_RUNTIME_LIST, RuntimeListSchema } from "./labrastro-quota-schemas";
import type {
  AgentRuntime,
  ChatSendOptions,
  ChatSession,
  InboxItem,
  IssueUsageRow,
  SearchIssuesResponse,
  SendChatMessageResponse,
} from "../types";
import { IssueGraphSchema, type IssueGraph, type IssueGraphRequest } from "./issue-graph-schemas";

export { parseRequiredResponse } from "./labrastro-api-helpers";

const labrastroIssueGraphApi = {
  async getIssueGraph(this: ApiClient, wsId: string, request: IssueGraphRequest, options?: { signal?: AbortSignal }): Promise<IssueGraph | null> {
    const search = new URLSearchParams({ query: JSON.stringify(request.query) });
    if (request.focusIssueId) search.set("focus_issue_id", request.focusIssueId);
    const raw = await clientFetch<unknown>(this, `/api/workspaces/${encodeURIComponent(wsId)}/issues/graph?${search}`, {
      signal: options?.signal,
      // Pin both transport scope and cache identity, even across a route switch.
      headers: { "X-Workspace-ID": wsId, "X-Workspace-Slug": "" },
    });
    return parseWithFallback<IssueGraph | null>(raw, IssueGraphSchema, null, {
      endpoint: "GET /api/workspaces/:workspaceId/issues/graph",
    });
  },
};
type LabrastroIssueGraphApi = typeof labrastroIssueGraphApi;

// Upstream dropped this reader with its unused session hook (MUL-11128). The
// fork's side chat still needs it: a side chat is absent from the session list
// until its first message.
const labrastroChatSessionApi = {
  async getChatSession(this: ApiClient, id: string): Promise<ChatSession> {
    const raw = await clientFetch<unknown>(this, `/api/chat/sessions/${id}`);
    return parseWithFallback<ChatSession>(raw, ChatSessionSchema, EMPTY_CHAT_SESSION, {
      endpoint: "GET /api/chat/sessions/:id",
    });
  },
};
type LabrastroChatSessionApi = typeof labrastroChatSessionApi;

const LabrastroSearchIssuesResponseSchema = SearchIssuesResponseSchema.extend({
  has_more: z.boolean().optional(),
});

const IssueUsageListSchema = z.array(z.object({
  issue_id: z.string().min(1),
  provider: z.string().default(""),
  model: z.string().default(""),
  input_tokens: z.number().default(0),
  output_tokens: z.number().default(0),
  cache_read_tokens: z.number().default(0),
  cache_write_tokens: z.number().default(0),
  cost_usd_ticks: z.number().optional(),
  uncosted_input_tokens: z.number().optional(),
  uncosted_output_tokens: z.number().optional(),
  uncosted_cache_read_tokens: z.number().optional(),
  uncosted_cache_write_tokens: z.number().optional(),
}).loose());

// Extensions of upstream methods live here so client.ts remains upstream plus
// its single installation hook. The original overloads continue to work.
type LabrastroWorkspaceScope = string | { workspaceId: string };

const labrastroCoreApi = {
  async searchIssues(
    this: ApiClient,
    params: {
      q: string;
      limit?: number;
      offset?: number;
      include_closed?: boolean;
      allow_partial?: boolean;
      project_id?: string;
      scope?: "all" | "title_desc";
      signal?: AbortSignal;
    },
  ): Promise<SearchIssuesResponse> {
    const search = new URLSearchParams({ q: params.q });
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.offset !== undefined) search.set("offset", String(params.offset));
    if (params.include_closed) search.set("include_closed", "true");
    if (params.allow_partial) search.set("allow_partial", "true");
    if (params.project_id) search.set("project_id", params.project_id);
    if (params.scope && params.scope !== "all") search.set("scope", params.scope);
    const raw = await clientFetch<unknown>(
      this,
      `/api/issues/search?${search}`,
      params.signal ? { signal: params.signal } : undefined,
    );
    return parseWithFallback(raw, LabrastroSearchIssuesResponseSchema, EMPTY_SEARCH_ISSUES_RESPONSE, {
      endpoint: "GET /api/issues/search",
    });
  },

  async listRuntimes(
    this: ApiClient,
    params?: { workspace_id?: string; owner?: "me" },
    workspaceSlug?: string,
  ): Promise<AgentRuntime[]> {
    const search = new URLSearchParams();
    if (params?.workspace_id) search.set("workspace_id", params.workspace_id);
    if (params?.owner) search.set("owner", params.owner);
    const raw = await clientFetch<unknown>(this, `/api/runtimes?${search}`, {
      headers: workspaceSlug ? { "X-Workspace-Slug": workspaceSlug } : undefined,
    });
    return parseWithFallback<AgentRuntime[]>(raw, RuntimeListSchema, EMPTY_RUNTIME_LIST, {
      endpoint: "GET /api/runtimes",
    });
  },

  async listWorkspaceIssueUsage(this: ApiClient): Promise<IssueUsageRow[]> {
    const raw = await clientFetch<unknown>(this, "/api/issues/usage-summary");
    return parseWithFallback<IssueUsageRow[]>(raw, IssueUsageListSchema, [], {
      endpoint: "GET /api/issues/usage-summary",
    });
  },

  async listInbox(
    this: ApiClient,
    optionsOrSignal: { view?: "grouped"; signal?: AbortSignal } | AbortSignal = {},
    freshness?: { fresh?: boolean },
  ): Promise<InboxItem[]> {
    const options: { view?: "grouped"; signal?: AbortSignal } = "aborted" in optionsOrSignal
      ? { signal: optionsOrSignal }
      : optionsOrSignal;
    const params = new URLSearchParams();
    if (options.view) params.set("view", options.view);
    if (freshness?.fresh) params.set("fresh", "1");
    const path = params.size ? `/api/inbox?${params}` : "/api/inbox";
    const raw = await clientFetch<unknown>(this, path, { signal: options.signal });
    return parseWithFallback(raw, InboxItemListSchema, EMPTY_INBOX_ITEMS, {
      endpoint: "GET /api/inbox",
    });
  },

  async sendChatMessage(
    this: ApiClient,
    sessionId: string,
    content: string,
    attachmentIds?: string[],
    submissionIdOrOptions?: string | ChatSendOptions & { workspace?: LabrastroWorkspaceScope },
    options?: ChatSendOptions & { workspace?: LabrastroWorkspaceScope },
  ): Promise<SendChatMessageResponse> {
    const submissionId = typeof submissionIdOrOptions === "string" ? submissionIdOrOptions : undefined;
    const legacyOptions = typeof submissionIdOrOptions === "object" ? submissionIdOrOptions : undefined;
    const queue = options?.queue ?? legacyOptions?.queue;
    const workspace = options?.workspace ?? legacyOptions?.workspace;
    const body: {
      content: string;
      steer: boolean;
      preserve_order?: boolean;
      attachment_ids?: string[];
      submission_id?: string;
      quoted_message_id?: string;
    } = { content, steer: queue !== true };
    if (options?.preserveOrder ?? legacyOptions?.preserveOrder) body.preserve_order = true;
    const quote = options?.quotedMessage ?? legacyOptions?.quotedMessage;
    if (quote) body.quoted_message_id = quote.id;
    if (submissionId) body.submission_id = submissionId;
    if (attachmentIds && attachmentIds.length > 0) body.attachment_ids = attachmentIds;
    const raw = await clientFetch<unknown>(this, `/api/chat/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: typeof workspace === "object"
        ? { "X-Workspace-Slug": "", "X-Workspace-ID": workspace.workspaceId }
        : workspace ? { "X-Workspace-Slug": workspace } : undefined,
      body: JSON.stringify(body),
    });
    const response = parseWithFallback<SendChatMessageResponse | null>(
      raw,
      SendChatMessageResponseSchema,
      null,
      { endpoint: "POST /api/chat/sessions/:id/messages" },
    );
    if (!response) throw new Error("invalid send chat message response");
    return response;
  },
};

// Infer every public method from its implementation; interface merging keeps
// existing ApiClient imports and mocks typed without duplicating signatures.
declare module "./client" {
  interface ApiClient extends
    LabrastroIssueGraphApi,
    LabrastroChatSessionApi,
    LabrastroAgentFolderApi,
    LabrastroEngineeringApi,
    LabrastroClauseBindingApi,
    LabrastroVerdictApi,
    LabrastroTraceabilityApi,
    LabrastroIntentApi,
    LabrastroWikiAgentApi,
    LabrastroWikiChecksApi,
    LabrastroImpactPreviewApi,
    LabrastroSkillApi,
    LabrastroMessageDeliveryApi,
    LabrastroLarkApi,
    LabrastroQuotaApi,
    LabrastroYskApi,
    LabrastroInspirationApi {
    searchIssues(params: {
      q: string;
      limit?: number;
      offset?: number;
      include_closed?: boolean;
      allow_partial?: boolean;
      project_id?: string;
      scope?: "all" | "title_desc";
      signal?: AbortSignal;
    }): Promise<SearchIssuesResponse>;
    listWorkspaceIssueUsage(): Promise<IssueUsageRow[]>;
    listInbox(optionsOrSignal?: { view?: "grouped"; signal?: AbortSignal } | AbortSignal, freshness?: { fresh?: boolean }): Promise<InboxItem[]>;
    sendChatMessage(
      sessionId: string,
      content: string,
      attachmentIds?: string[],
      submissionIdOrOptions?: string | ChatSendOptions & { workspace?: LabrastroWorkspaceScope },
      options?: ChatSendOptions & { workspace?: LabrastroWorkspaceScope },
    ): Promise<SendChatMessageResponse>;
  }
}

export function installLabrastroApi(target: { prototype: ApiClient }, errorConstructor: typeof ApiError): void {
  installLabrastroApiError(errorConstructor);
  installLabrastroApiOverrides(target, labrastroCoreApi);
  installLabrastroApiMethods(target, labrastroIssueGraphApi);
  installLabrastroApiMethods(target, labrastroChatSessionApi);
  installLabrastroAgentFolderApi(target);
  installLabrastroEngineeringApi(target);
  installLabrastroClauseBindingApi(target);
  installLabrastroVerdictApi(target);
  installLabrastroTraceabilityApi(target);
  installLabrastroIntentApi(target);
  installLabrastroWikiAgentApi(target);
  installLabrastroWikiChecksApi(target);
  installLabrastroImpactPreviewApi(target);
  installLabrastroSkillApi(target);
  installLabrastroMessageDeliveryApi(target);
  installLabrastroLarkApi(target);
  installLabrastroQuotaApi(target);
  installLabrastroYskApi(target);
  installLabrastroInspirationApi(target);
}

export { EngineeringConfigSchema, EngineeringUpdatedSchema, WikiPageSchema, WikiTreeSchema, WikiRevisionSchema } from "./labrastro-engineering-schemas";
export type { EngineeringConfig, WikiPage, WikiTree, WikiRevision } from "./labrastro-engineering-schemas";
