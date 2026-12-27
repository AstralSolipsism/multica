"use client";

import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { releaseWarnings } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { issueWriteMutationKey } from "@multica/core/issues/mutations";
import { useT } from "../../i18n";

// Subscribe once per workspace, including writes from list and board actions.
export function ReleaseWarnings() {
  const qc = useQueryClient();
  const wsId = useWorkspaceId();
  const { t } = useT("engineering");
  useEffect(() => {
    const [kind] = issueWriteMutationKey(wsId);
    return qc.getMutationCache().subscribe(event => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      const [type, workspace] = event.mutation.options.mutationKey ?? [];
      if (type !== kind || workspace !== wsId) return;
      const warnings = releaseWarnings(event.action.data);
      if (!warnings.length) return;
      toast.warning(t(($) => $.release.permitted), {
        description: <ul className="max-h-48 space-y-2 overflow-y-auto">
          {warnings.map((item, i) => <li key={i}>{item.identifier} {item.detail} {item.recovery_action}</li>)}
        </ul>,
      });
    });
  }, [qc, wsId, t]);
  return null;
}
