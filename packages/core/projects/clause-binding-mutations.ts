import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type IssueClauseBindingInput } from "../api";
import { useWorkspaceId } from "../hooks";
import { clauseBindingKeys } from "./clause-binding-queries";

type SaveBindingInput = {
  issueId: string;
  bindingId?: string;
  data: IssueClauseBindingInput;
};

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
      void qc.invalidateQueries({ queryKey: clauseBindingKeys.issue(wsId, issueId) });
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
      void qc.invalidateQueries({ queryKey: clauseBindingKeys.issue(wsId, issueId) });
    },
  });
}
