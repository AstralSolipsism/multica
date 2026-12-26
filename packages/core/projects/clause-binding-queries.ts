import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";

export const clauseBindingKeys = {
  all: (wsId: string) => ["issue-clause-bindings", wsId] as const,
  issue: (wsId: string, issueId: string) => [...clauseBindingKeys.all(wsId), issueId] as const,
};

export function issueClauseBindingsOptions(wsId: string, issueId: string) {
  return queryOptions({
    queryKey: clauseBindingKeys.issue(wsId, issueId),
    queryFn: () => api.getIssueClauseBindings(wsId, issueId),
  });
}
