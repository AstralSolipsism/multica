import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import type { ImpactPlan } from "../api/labrastro-impact-preview-api";
import { useWorkspaceId } from "../hooks";
import { issueKeys } from "../issues/queries";
import { clauseBindingKeys } from "./clause-binding-queries";
import { refreshClauseReferences } from "./traceability-queries";

export function useApplyWikiImpact(projectId: string) {
  const wsId = useWorkspaceId();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (plan: ImpactPlan) => api.applyWikiImpact(wsId, projectId, plan),
    networkMode: "always",
    retry: false,
    onSuccess: ({ results }) => {
      for (const item of results) {
        if (item.kind === "notify_in_flight") {
          void qc.invalidateQueries({ queryKey: issueKeys.timeline(item.issueId) });
        } else {
          void qc.invalidateQueries({ queryKey: clauseBindingKeys.issue(wsId, item.issueId) });
        }
      }
      if (results.some(item => item.kind !== "notify_in_flight")) {
        void qc.invalidateQueries({ queryKey: issueKeys.all(wsId) });
      }
      refreshClauseReferences(qc, wsId);
    },
  });
}
