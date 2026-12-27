import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import type { ImpactRequest } from "../api/labrastro-impact-preview-api";
import type { WikiDecision, WikiSettings } from "../api/labrastro-wiki-agent-api";
import { engineeringProjectKeys } from "./engineering-query-keys";
import { clauseBindingKeys } from "./clause-binding-queries";
import { wikiAgentKey } from "./wiki-agent-queries";

function useRefreshApprovals(wsId: string, projectId: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: clauseBindingKeys.all(wsId) });
    return qc.invalidateQueries({ queryKey: engineeringProjectKeys.wikiRoot(wsId, projectId) });
  };
}

export function useActivateWikiClause(wsId: string, projectId: string) {
  return useMutation({
    mutationFn: ({ clauseId, versionId }: { clauseId: string; versionId: string }) =>
      api.activateWikiClause(wsId, projectId, clauseId, versionId),
    onSettled: useRefreshApprovals(wsId, projectId),
    retry: false,
  });
}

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
    mutationFn: ({ id, ...input }: { id: string } & WikiDecision) =>
      api.decideWikiProposal(wsId, projectId, id, input),
    onSettled: useRefreshApprovals(wsId, projectId),
    retry: false,
  });
  return { ask, configure, decide };
}
