"use client";

import { useEffect } from "react";
import { toast } from "sonner";
import { releaseWarnings } from "@multica/core/api";
import { issueWriteMutationKey } from "@multica/core/issues/mutations";
import { useT } from "../../i18n";
import { useOptionalQueryClient } from "../actions/issue-undo";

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
