"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, inspirationKeys } from "@multica/core/api";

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
