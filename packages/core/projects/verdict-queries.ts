import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { engineeringProjectKeys } from "./engineering-query-keys";
import { clauseBindingKeys } from "./clause-binding-queries";
import { traceabilityKey } from "./traceability-queries";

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
  void qc.invalidateQueries({
    queryKey: traceabilityKey(wsId),
    predicate: ({ state }) => {
      const data = state.data as Awaited<ReturnType<typeof api.getTraceability>> | undefined;
      return changes.all || !!data?.items.some(row => row.bindings.some(b =>
        changes.issueIds.has(b.issueId) || b.patches.some(p => changes.prIds.has(p.pull_request_id))));
    },
  });
  void qc.invalidateQueries({
    queryKey: engineeringProjectKeys.engineeringRoot(wsId),
    predicate: ({ queryKey, state }) => {
      if (queryKey[4] !== "boundary-check") return false;
      if (changes.all || changes.issueIds.has(String(queryKey[5]))) return true;
      const report = state.data as Awaited<ReturnType<typeof api.getIssueBoundaryCheck>> | undefined;
      return !!report && [report, ...(report.additional_reports ?? [])].some(p =>
        !!p.pull_request_id && changes.prIds.has(p.pull_request_id));
    },
  });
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
