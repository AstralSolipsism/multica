import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { clauseBindingKeys } from "./clause-binding-queries";

export function issueVerdictsOptions(wsId: string, projectId: string, issueId: string) {
  return queryOptions({
    queryKey: [...clauseBindingKeys.issue(wsId, issueId), "verdicts", projectId],
    queryFn: () => api.getIssueReviewVerdicts(wsId, issueId),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: true,
  });
}

export function refreshIssueVerdicts(qc: QueryClient, wsId: string, changes: {
  all: boolean; issueIds: Set<string>; prIds: Set<string>;
}) {
  const issues = clauseBindingKeys.issues(wsId);
  void qc.invalidateQueries({
    queryKey: issues,
    predicate: ({ queryKey, state }) => {
      const [issueId, kind] = queryKey.slice(issues.length);
      if (kind !== "verdicts") return false;
      if (changes.all || changes.issueIds.has(String(issueId))) return true;
      const data = state.data as Awaited<ReturnType<typeof api.getIssueReviewVerdicts>> | undefined;
      return !!data?.patches.some(p => changes.prIds.has(p.pull_request_id));
    },
  });
}
