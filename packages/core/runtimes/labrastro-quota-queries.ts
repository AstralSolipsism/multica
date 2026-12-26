import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";
import { runtimeKeys } from "./queries";

export const quotaSourceKeys = {
  all: () => ["me", "quota-sources"] as const,
  workspace: (wsId: string) => [...runtimeKeys.all(wsId), "quota-sources"] as const,
};

export function quotaSourceListOptions() {
  return queryOptions({
    queryKey: quotaSourceKeys.all(),
    queryFn: () => api.listQuotaSources(),
    staleTime: 30 * 1000,
  });
}

export function workspaceQuotaSourceListOptions(wsId: string) {
  return queryOptions({
    queryKey: quotaSourceKeys.workspace(wsId),
    queryFn: () => api.listWorkspaceQuotaSources(wsId),
    staleTime: 30 * 1000,
    // The Runtimes page's on-demand refresh only acts on a list fetched for
    // the current visit: a stale cached list is refetched when the page
    // comes back into view, as it would be on a fresh mount.
    refetchOnWindowFocus: true,
  });
}
