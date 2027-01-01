import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type ReleasePolicy, type ReleaseTarget } from "../api";
import { engineeringProjectKeys } from "./engineering-query-keys";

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
