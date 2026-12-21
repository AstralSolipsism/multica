"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, inspirationKeys } from "@multica/core/api";

/** Undo the caller's latest inspiration operation. Toasts stay with the caller. */
export function useInspirationUndo(wsId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (operationId: string) =>
      api.undoInspirationOperation(wsId, operationId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: inspirationKeys.all(wsId) });
    },
  });
}
