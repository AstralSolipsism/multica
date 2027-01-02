import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { api } from "../api";
import type { WorkspaceWikiCheckList } from "../api/labrastro-wiki-checks-api";
import type { WorkspacePaths } from "../paths";
import { engineeringProjectKeys } from "./engineering-query-keys";

export type {
  WorkspaceWikiCheckItem,
  WorkspaceWikiCheckLatest,
  WorkspaceWikiCheckList,
} from "../api/labrastro-wiki-checks-api";

export const workspaceWikiChecksKey = (wsId: string, viewer?: string) =>
  [...engineeringProjectKeys.engineeringRoot(wsId), "wiki-checks", ...(viewer ? [viewer] : [])] as const;

const TERMINAL_WIKI_CHECK_STATUSES = new Set(["completed", "failed", "cancelled"]);

export function isWikiCheckActiveStatus(status: string | null | undefined): boolean {
  return Boolean(status && !TERMINAL_WIKI_CHECK_STATUSES.has(status));
}

export function workspaceWikiChecksOptions(wsId: string, viewer?: string) {
  return queryOptions({
    queryKey: workspaceWikiChecksKey(wsId, viewer),
    queryFn: ({ signal }): Promise<WorkspaceWikiCheckList> =>
      api.listWorkspaceWikiChecks(wsId, signal),
    retry: false,
    gcTime: 0,
    refetchInterval: (q) => {
      const items = q.state.data?.items;
      if (!items || items.length === 0) return false;
      const hasActive = items.some((item) => isWikiCheckActiveStatus(item.latest_check?.status));
      return hasActive ? 2000 : 15000;
    },
  });
}

export function dropRevokedWikiChecks(qc: QueryClient, wsId: string, projectId: string): void {
  const queryKey = workspaceWikiChecksKey(wsId);
  qc.setQueriesData<WorkspaceWikiCheckList>({ queryKey }, (prev) => {
    if (!prev) return prev;
    const items = prev.items.filter((item) => item.project_id !== projectId);
    return items.length === prev.items.length ? prev : { ...prev, items };
  });
  void qc.cancelQueries({ queryKey }).then(() => qc.invalidateQueries({ queryKey }));
}

export function projectCheckinHref(wsPaths: Pick<WorkspacePaths, "projectDetail">, projectId: string): string {
  return `${wsPaths.projectDetail(projectId)}?tab=chat&checkin=1`;
}

export function projectWikiRecordsHref(wsPaths: Pick<WorkspacePaths, "projectDetail">, projectId: string): string {
  return `${wsPaths.projectDetail(projectId, { tab: "wiki" })}&wiki_records=1`;
}

export function projectEngineeringSettingsHref(wsPaths: Pick<WorkspacePaths, "projectDetail">, projectId: string): string {
  return `${wsPaths.projectDetail(projectId, { tab: "overview" })}&engineering_settings=1`;
}
