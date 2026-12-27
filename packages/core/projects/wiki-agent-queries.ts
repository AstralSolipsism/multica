import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";
import { engineeringProjectKeys } from "./engineering-query-keys";
export type { WikiAgent, WikiTurn, WikiProposal, WikiDecision, WikiSettings } from "../api/labrastro-wiki-agent-api";

export const wikiAgentKey = (wsId: string, projectId: string) =>
  [...engineeringProjectKeys.wikiRoot(wsId, projectId), "agent"] as const;

export function wikiAgentOptions(wsId: string, projectId: string) {
  return queryOptions({
    queryKey: wikiAgentKey(wsId, projectId),
    queryFn: ({ signal }) => api.getWikiAgent(wsId, projectId, signal),
    retry: false, gcTime: 0,
    refetchInterval: (q) => q.state.data?.turns.some((t) =>
      !["completed", "failed", "cancelled"].includes(t.status)) ? 2000 : 15000,
  });
}

export function wikiProposalsOptions(wsId: string, projectId: string) {
  return queryOptions({
    queryKey: [...wikiAgentKey(wsId, projectId), "proposals"],
    queryFn: ({ signal }) => api.wikiAgentProposals(wsId, projectId, signal),
    retry: false, gcTime: 0, refetchInterval: 15000,
  });
}
