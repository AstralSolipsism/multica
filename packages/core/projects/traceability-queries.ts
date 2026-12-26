import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { clauseBindingKeys } from "./clause-binding-queries";
import { engineeringProjectKeys } from "./engineering-query-keys";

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

// A binding or access change can affect another project's Wiki footer.
export function refreshClauseReferences(qc: QueryClient, wsId: string, cause: "access" | "binding" = "binding") {
  const trace = { queryKey: traceabilityKey(wsId) };
  if (cause === "access") void qc.resetQueries(trace);
  else void qc.invalidateQueries(trace);
  void qc.invalidateQueries({
    queryKey: engineeringProjectKeys.engineeringRoot(wsId),
    predicate: ({ queryKey }) => queryKey[4] === "page",
  });
}
