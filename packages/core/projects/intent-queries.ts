import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../api";
import type { IntentFilter, IntentTarget } from "../api/labrastro-intent-api";
import { engineeringProjectKeys } from "./engineering-query-keys";

export { parseIntentDiscussion, type IntentDiscussion, type IntentReceipt, type IntentReport,
  type IntentTarget } from "../api/labrastro-intent-api";
export type IntentScope = { wsId: string; projectId: string; viewer: string; epoch: number; turn?: string };

export function intentKey(scope: IntentScope) {
  return [...engineeringProjectKeys.wikiRoot(scope.wsId, scope.projectId), "intent", scope.viewer, scope.epoch, scope.turn];
}

export function intentModelOptions(scope: IntentScope, target: IntentTarget) {
  return queryOptions({
    queryKey: [...intentKey(scope), "model", target], retry: false, gcTime: 0,
    queryFn: ({ signal }) => api.getIntentModel(scope.wsId, scope.projectId, target, signal),
  });
}

export function intentChecksOptions(scope: IntentScope, filter: IntentFilter) {
  return infiniteQueryOptions({
    queryKey: [...intentKey(scope), "list", filter], retry: false, gcTime: 0,
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => api.listIntentChecks(scope.wsId, scope.projectId,
      pageParam ? { ...filter, cursor: pageParam } : filter, signal),
    getNextPageParam: page => page.next_cursor || undefined,
    refetchInterval: 15000,
  });
}

export function intentReportOptions(scope: IntentScope, id: string) {
  return queryOptions({
    queryKey: [...intentKey(scope), "report", id], retry: false, gcTime: 0,
    queryFn: ({ signal }) => api.getIntentCheck(scope.wsId, scope.projectId, id, signal),
    refetchInterval: q => q.state.data && ["pending_confirmation", "queued", "running"].includes(q.state.data.receipt.phase) ? 5000 : false,
  });
}
