import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../api";
import type { WikiAgent } from "../api/labrastro-wiki-agent-api";
import { engineeringProjectKeys } from "./engineering-query-keys";
export type { WikiAgent, WikiTurn, WikiProposal, WikiDecision, WikiSettings } from "../api/labrastro-wiki-agent-api";

export const wikiAgentKey = (wsId: string, projectId: string) =>
  [...engineeringProjectKeys.wikiRoot(wsId, projectId), "agent"] as const;

export function wikiAgentOptions(wsId: string, projectId: string, checkInput?: string) {
  const key = wikiAgentKey(wsId, projectId);
  return queryOptions({
    queryKey: checkInput ? [...key, "check", checkInput] : key,
    queryFn: ({ signal }) => checkInput
      ? api.getWikiAgent(wsId, projectId, signal, { checkInput })
      : api.getWikiAgent(wsId, projectId, signal),
    retry: false, gcTime: 0,
    refetchInterval: (q) => q.state.data?.turns.some((t) =>
      !["completed", "failed", "cancelled"].includes(t.status)) ? 2000 : 15000,
  });
}

// The server limits inputs before the view filters by source or kind.
function olderCursor(page?: WikiAgent) {
  return page?.turns.length === 40 ? page.turns.at(-1)?.input_id : undefined;
}

export function wikiAgentHistoryOptions(wsId: string, projectId: string, latest?: WikiAgent) {
  const before = olderCursor(latest);
  const key = wikiAgentKey(wsId, projectId);
  return infiniteQueryOptions({
    queryKey: [...key, "history", latest?.binding_epoch, before],
    enabled: false, retry: false, gcTime: 0,
    initialPageParam: before,
    queryFn: async ({ client, pageParam, signal }) => {
      const page = await api.getWikiAgent(wsId, projectId, signal, pageParam);
      if (page.binding_epoch !== latest?.binding_epoch) {
        void client.invalidateQueries({ queryKey: key });
        return null;
      }
      return page;
    },
    getNextPageParam: page => page && olderCursor(page),
  });
}

export function wikiProposalsOptions(wsId: string, projectId: string) {
  return queryOptions({
    queryKey: [...wikiAgentKey(wsId, projectId), "proposals"],
    queryFn: ({ signal }) => api.wikiAgentProposals(wsId, projectId, signal),
    retry: false, gcTime: 0, refetchInterval: 15000,
  });
}
