import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";
import type { ImpactRequest } from "../api/labrastro-impact-preview-api";
import { clauseBindingKeys } from "./clause-binding-queries";

export type { ImpactPreview, ImpactRequest } from "../api/labrastro-impact-preview-api";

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
