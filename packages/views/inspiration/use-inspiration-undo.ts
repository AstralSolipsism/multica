"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, inspirationKeys } from "@multica/core/api";
import { toast } from "sonner";
import { useT } from "../i18n";
import { inspirationErrorMessage } from "./errors";

interface InspirationUndoCallbacks {
  onSuccess?: () => void;
  onError?: (error: Error) => void;
}

export function useInspirationUndo(wsId: string, callbacks?: InspirationUndoCallbacks) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (operationId: string) =>
      api.undoInspirationOperation(wsId, operationId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: inspirationKeys.all(wsId) });
      callbacks?.onSuccess?.();
    },
    onError: (error) => callbacks?.onError?.(error),
  });
}

export function useItemUndoToastOptions(workspaceId: string) {
  const { t } = useT("inspiration");
  const undo = useInspirationUndo(workspaceId, {
    onSuccess: () => toast.success(t(($) => $.chat.undone_toast)),
    onError: (error) => toast.error(inspirationErrorMessage(
      error,
      t(($) => $.chat.undo_failed),
      t(($) => $.common.admin_required),
    )),
  });
  return (operationId: string) => ({
    duration: 8000,
    action: { label: t(($) => $.common.undo), onClick: () => undo.mutate(operationId) },
  });
}
