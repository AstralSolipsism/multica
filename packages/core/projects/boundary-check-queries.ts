import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";
import { engineeringProjectKeys } from "./engineering-query-keys";

export type { BoundaryComparison } from "../api/labrastro-boundary-check-api";

export function issueBoundaryCheckOptions(wsId: string, projectId: string, issueId: string) {
  return queryOptions({
    queryKey: [...engineeringProjectKeys.wikiRoot(wsId, projectId), "boundary-check", issueId],
    queryFn: () => api.getIssueBoundaryCheck(wsId, issueId),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: true,
  });
}
