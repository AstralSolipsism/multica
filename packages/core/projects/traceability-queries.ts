import { queryOptions, type QueryClient, type QueryFilters } from "@tanstack/react-query";
import { api } from "../api";
import { clauseBindingKeys } from "./clause-binding-queries";
import { engineeringProjectKeys } from "./engineering-query-keys";
import type { ImpactPreview, ImpactRequest } from "../api/labrastro-impact-preview-api";

export type { TraceBinding, TraceRow } from "../api/labrastro-traceability-api";

export const traceabilityKey = (wsId: string) => [...clauseBindingKeys.all(wsId), "traceability"] as const;

export function traceabilityOptions(wsId: string, projectId: string, clause: string) {
  return queryOptions({
    queryKey: [...traceabilityKey(wsId), projectId, clause],
    queryFn: ({ signal }) => api.getTraceability(wsId, projectId, clause, signal),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
}

export type { ImpactPreview, ImpactRequest };

export const impactPreviewKey = (wsId: string) => [...clauseBindingKeys.all(wsId), "impact-preview"] as const;

export function impactPreviewOptions(wsId: string, projectId: string, request: ImpactRequest) {
  return queryOptions({
    queryKey: [...impactPreviewKey(wsId), projectId, request],
    queryFn: ({ signal }) => api.previewWikiImpact(wsId, projectId, request, signal),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
}

// A binding or access change can affect another project's Wiki footer.
export function refreshClauseReferences(qc: QueryClient, wsId: string, cause: "access" | "binding" = "binding") {
  for (const queryKey of [traceabilityKey(wsId), impactPreviewKey(wsId)]) {
    if (cause === "access") void qc.resetQueries({ queryKey });
    else void qc.invalidateQueries({ queryKey });
  }
  const root = engineeringProjectKeys.engineeringRoot(wsId);
  const boundaries: QueryFilters = { queryKey: root, predicate: ({ queryKey }) => queryKey[4] === "boundary-check" };
  if (cause === "access") void qc.resetQueries(boundaries);
  else void qc.invalidateQueries(boundaries);
  void qc.invalidateQueries({
    queryKey: root,
    predicate: ({ queryKey }) => queryKey[4] === "page",
  });
}
