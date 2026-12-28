import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import type { IntentConfirmation } from "../api/labrastro-intent-api";
import { intentKey, type IntentScope } from "./intent-queries";

export function useConfirmIntent(scope: IntentScope, id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: IntentConfirmation) => api.confirmIntentCheck(scope.wsId, scope.projectId, id, input),
    onSettled: () => client.invalidateQueries({ queryKey: intentKey(scope) }),
    retry: false,
  });
}
