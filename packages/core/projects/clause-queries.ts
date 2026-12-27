import { queryOptions } from "@tanstack/react-query";
import { api, ApiError, errorCode } from "../api";
import { defaultQueryRetry } from "../query-client";
import { engineeringProjectKeys } from "./engineering-query-keys";

export function clauseOptions(wsId: string, projectId: string, page: string) {
  return queryOptions({
    queryKey: [...engineeringProjectKeys.wikiClauses(wsId, projectId), page],
    queryFn: () => api.listWikiClauses(wsId, projectId, page),
    retry: (count, error) => errorCode(error) !== "engineering_disabled"
      && !(error instanceof ApiError && error.status === 404) && defaultQueryRetry(count, error),
  });
}
