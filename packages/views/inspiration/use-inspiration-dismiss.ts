"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, inspirationKeys } from "@multica/core/api";
import { toast } from "sonner";
import { useT } from "../i18n";
import { useInspirationUndo } from "./use-inspiration-undo";
import { inspirationErrorMessage } from "./errors";

type DismissInput = { all_closed: true } | { record_keys: string[] };

export function useInspirationDismiss(workspaceId: string) {
  const { t } = useT("inspiration");
  const queryClient = useQueryClient();
  const [latestOperationId, setLatestOperationId] = useState<string | null>(null);
  const undo = useInspirationUndo(workspaceId, {
    onSuccess: () => {
      setLatestOperationId(null);
      toast.success(t(($) => $.submissions.undo_success));
    },
    onError: (error) => toast.error(inspirationErrorMessage(error, t(($) => $.submissions.undo_failed), t(($) => $.common.admin_required))),
  });
  const dismiss = useMutation({
    mutationFn: (input: DismissInput) => api.dismissMyInspirationSubmissions(workspaceId, input),
    onSuccess: async (operation) => {
      setLatestOperationId(operation.operation_id);
      toast.success(t(($) => $.submissions.dismiss_success), {
        action: { label: t(($) => $.common.undo), onClick: () => undo.mutate(operation.operation_id) },
      });
      await queryClient.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
    },
    onError: (error) => toast.error(inspirationErrorMessage(error, t(($) => $.submissions.dismiss_failed), t(($) => $.common.admin_required))),
  });

  return {
    busy: dismiss.isPending || undo.isPending,
    dismiss,
    latestOperationId,
    undo,
  };
}
