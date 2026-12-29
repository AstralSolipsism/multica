"use client";

import { createContext, useEffect, type ComponentType } from "react";
import { toast } from "sonner";
import { releaseWarnings } from "@multica/core/api";
import { statusCategoryOfKey } from "@multica/core/issues";
import type { ImpactRequest } from "@multica/core/projects/queries";
import { issueWriteMutationKey } from "@multica/core/issues/mutations";
import { useT } from "../../i18n";
import { useOptionalQueryClient } from "../shared/actions/issue-undo";
import { useStatusDisplay } from "../shared/utils/status-label";
import { StatusIcon } from "../shared/components/status-icon";

export const IssueImpactPreview = createContext<ComponentType<{
  projectId: string;
  request: ImpactRequest;
}> | null>(null);

export function IssueStatusText({ wsId, status, category }: {
  wsId: string;
  status: string;
  category?: string;
}) {
  const { label, colorOf, iconOf } = useStatusDisplay(wsId);
  return <>
    {category !== undefined && <StatusIcon status={status} category={statusCategoryOfKey(category)}
      color={colorOf(status)} icon={iconOf(status)} className="size-3.5 shrink-0" />}
    {label(status)}
  </>;
}

// Subscribe once per workspace, including writes from list and board actions.
export function ReleaseWarnings({ workspaceId }: { workspaceId?: string }) {
  const qc = useOptionalQueryClient();
  const { t } = useT("engineering");
  useEffect(() => {
    if (!qc || !workspaceId) return;
    const [kind] = issueWriteMutationKey(workspaceId);
    return qc.getMutationCache().subscribe(event => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      const [type, workspace] = event.mutation.options.mutationKey ?? [];
      if (type !== kind || workspace !== workspaceId) return;
      const warnings = releaseWarnings(event.action.data);
      if (!warnings.length) return;
      toast.warning(t(($) => $.release.permitted), {
        description: <ul className="max-h-48 space-y-2 overflow-y-auto">
          {warnings.map((item, i) => <li key={i}>{item.identifier} {item.detail} {item.recovery_action}</li>)}
        </ul>,
      });
    });
  }, [qc, workspaceId, t]);
  return null;
}
