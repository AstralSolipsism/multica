import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api, type IssueClauseBindingInput } from "../api";
import { useWorkspaceId } from "../hooks";
import { clauseBindingKeys } from "./clause-binding-queries";
import { refreshClauseReferences } from "./traceability-queries";

type SaveBindingInput = {
  issueId: string;
  bindingId?: string;
  data: IssueClauseBindingInput;
};

function refreshBindings(qc: QueryClient, wsId: string, issueId: string) {
  void qc.invalidateQueries({ queryKey: clauseBindingKeys.issue(wsId, issueId) });
  refreshClauseReferences(qc, wsId);
}

export function useSaveIssueClauseBinding() {
  const wsId = useWorkspaceId();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ issueId, bindingId, data }: SaveBindingInput) => bindingId
      ? api.updateIssueClauseBinding(wsId, issueId, bindingId, data)
      : api.createIssueClauseBinding(wsId, issueId, data),
    networkMode: "always",
    retry: false,
    onSettled: (_result, _error, { issueId }) => {
      refreshBindings(qc, wsId, issueId);
    },
  });
}

export function useDeleteIssueClauseBinding() {
  const wsId = useWorkspaceId();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ issueId, bindingId }: { issueId: string; bindingId: string }) =>
      api.deleteIssueClauseBinding(wsId, issueId, bindingId),
    networkMode: "always",
    retry: false,
    onSettled: (_result, _error, { issueId }) => {
      refreshBindings(qc, wsId, issueId);
    },
  });
}
