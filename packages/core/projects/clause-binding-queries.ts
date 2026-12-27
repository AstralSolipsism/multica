import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";

export const clauseBindingKeys = {
  // Project access events invalidate this prefix; binding visibility is a
  // permission decision, not immutable issue content.
  all: (wsId: string) => ["projects", wsId, "issue-clause-bindings"] as const,
  issues: (wsId: string) => [...clauseBindingKeys.all(wsId), "issues"] as const,
  issue: (wsId: string, issueId: string) => [...clauseBindingKeys.issues(wsId), issueId] as const,
};

export function issueClauseBindingsOptions(wsId: string, issueId: string) {
  return queryOptions({
    queryKey: clauseBindingKeys.issue(wsId, issueId),
    queryFn: () => api.getIssueClauseBindings(wsId, issueId),
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
}

export function issueContractReceiptsOptions(wsId: string, issueId: string) {
  return queryOptions({
    queryKey: [...clauseBindingKeys.all(wsId), "receipts", issueId],
    queryFn: () => api.getIssueContractReceipts(wsId, issueId),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
  });
}
