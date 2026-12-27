import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import type { ImpactRequest } from "../api/labrastro-impact-preview-api";
import type { WikiDecision, WikiSettings } from "../api/labrastro-wiki-agent-api";
import { engineeringProjectKeys } from "./engineering-query-keys";
import { wikiAgentKey } from "./wiki-agent-queries";

export function useWikiAgentActions(wsId: string, projectId: string) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: wikiAgentKey(wsId, projectId) });
  const ask = useMutation({
    mutationFn: (input: ImpactRequest & { question: string }) => api.askWikiAgent(wsId, projectId, input),
    onSuccess: refresh, retry: false,
  });
  const configure = useMutation({
    mutationFn: (settings: WikiSettings) => api.setWikiAgent(wsId, projectId, settings),
    onSuccess: refresh, retry: false,
  });
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: WikiDecision }) =>
      api.decideWikiProposal(wsId, projectId, id, decision),
    onSettled: () => qc.invalidateQueries({ queryKey: engineeringProjectKeys.wikiRoot(wsId, projectId) }),
    retry: false,
  });
  return { ask, configure, decide };
}
