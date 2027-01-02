import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type ReleasePolicy, type ReleaseTarget } from "../api";
import { engineeringProjectKeys } from "./engineering-query-keys";
import { clauseBindingKeys } from "./clause-binding-queries";

export function issueReleaseHistoryOptions(wsId: string, projectId: string, issueId: string) {
  return queryOptions({
    queryKey: [...clauseBindingKeys.issue(wsId, issueId), "release-history", projectId],
    queryFn: () => api.getIssueReleaseHistory(wsId, issueId),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function releasePolicyOptions(wsId: string, projectId: string) {
  return queryOptions({
    queryKey: [...engineeringProjectKeys.engineeringAll(wsId, projectId), "release-policy"],
    queryFn: () => api.releasePolicy(wsId, projectId),
    staleTime: 0,
  });
}

export function useSetReleasePolicy(wsId: string, projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (update: Partial<ReleasePolicy>) => api.releasePolicy(wsId, projectId, update),
    retry: false,
    onSuccess: saved => qc.setQueryData(releasePolicyOptions(wsId, projectId).queryKey, saved),
  });
}

export function useCheckIssueRelease(wsId: string, issueId: string) {
  return useMutation({
    mutationFn: (target: ReleaseTarget) => api.checkIssueRelease(wsId, issueId, target, true),
    retry: false,
  });
}
