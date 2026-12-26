import { queryOptions } from "@tanstack/react-query";
import { z } from "zod";
import { api } from "../api";
import type { C4LookupKind } from "../api/labrastro-c4-api";
import { clauseBindingKeys } from "./clause-binding-queries";
import { engineeringProjectKeys } from "./engineering-query-keys";
export type { C4CanvasModel, C4Component, C4ModelDiff } from "../api/labrastro-c4-api";

// References pin the page UUID (survives slug changes), never the model or a URL.
const reference = z.object({
  projectId: z.string().uuid(), page: z.string().uuid(), revision: z.number().int().positive(), view: z.string(),
});
export type C4Reference = z.infer<typeof reference>;

export function parseC4Reference(body: string) {
  try {
    return reference.safeParse(JSON.parse(body)).data;
  } catch {
    return undefined;
  }
}

export function c4Options(wsId: string, projectId: string, page: string, revision?: number) {
  return queryOptions({
    queryKey: [...engineeringProjectKeys.wikiPageAll(wsId, projectId, page), "c4", revision ?? "current"],
    queryFn: () => api.getWikiC4(wsId, projectId, page, revision),
    retry: false,
  });
}

export function c4ComponentOptions(wsId: string, projectId: string, page: string, revision: number, latest: number, query: string, kind?: C4LookupKind) {
  return queryOptions({
    // A pinned model can have a new successor or lose access to a linked issue.
    queryKey: [...clauseBindingKeys.all(wsId), "c4", projectId, page, revision, latest, kind, query],
    queryFn: ({ signal }) => api.getWikiC4Components(wsId, projectId, page, revision, query, signal, kind),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
}

export function c4DiffOptions(wsId: string, projectId: string, page: string, from: number, to: number) {
  return queryOptions({
    queryKey: [...engineeringProjectKeys.wikiDiff(wsId, projectId, page, from, to), "c4"],
    queryFn: () => api.diffWikiC4(wsId, projectId, page, from, to),
    enabled: from > 0 && to > 0 && from !== to,
    retry: false,
  });
}
