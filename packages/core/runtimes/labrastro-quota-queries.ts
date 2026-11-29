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
  });
}
