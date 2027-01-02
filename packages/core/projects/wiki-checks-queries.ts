import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";
import type { WorkspaceWikiCheckList } from "../api/labrastro-wiki-checks-api";
import { engineeringProjectKeys } from "./engineering-query-keys";

export type {
  WorkspaceWikiCheckItem,
  WorkspaceWikiCheckLatest,
  WorkspaceWikiCheckList,
} from "../api/labrastro-wiki-checks-api";

export const workspaceWikiChecksKey = (wsId: string, viewer?: string) =>
  [...engineeringProjectKeys.engineeringRoot(wsId), "wiki-checks", ...(viewer ? [viewer] : [])] as const;

export function workspaceWikiChecksOptions(wsId: string, viewer?: string) {
  return queryOptions({
    queryKey: workspaceWikiChecksKey(wsId, viewer),
    queryFn: ({ signal }): Promise<WorkspaceWikiCheckList> =>
      typeof api.listWorkspaceWikiChecks === "function"
        ? api.listWorkspaceWikiChecks(wsId, signal)
        : Promise.resolve({ items: [] }),
    retry: false,
    gcTime: 0,
  });
}
