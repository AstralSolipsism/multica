import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";
import { engineeringProjectKeys } from "./engineering-query-keys";

export function clauseOptions(wsId: string, projectId: string, page: string) {
  return queryOptions({
    queryKey: [...engineeringProjectKeys.wikiRoot(wsId, projectId), "clauses", page],
    queryFn: () => api.listWikiClauses(wsId, projectId, page),
  });
}
