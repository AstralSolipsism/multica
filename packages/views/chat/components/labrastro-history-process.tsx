"use client";

import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@multica/ui/components/ui/button";
import { isTaskMessageTaskId, taskMessagesOptions } from "@multica/core/chat/queries";
import type { ChatMessage } from "@multica/core/types";
import { useT } from "../../i18n";

export interface HistoryProcess {
  onOpenChange(open: boolean): void;
  loading: boolean;
  failed: boolean;
  retry(): void;
}

/** Historical transcripts stay out of the request path until their fold is opened. */
export function useHistoryProcess(taskId: string | null, message: ChatMessage | undefined) {
  const canFetchTaskMessages = isTaskMessageTaskId(taskId);
  // A live turn keeps its mounted stream and fold state when the answer persists.
  const [historical] = useState(Boolean(message));
  const [processOpen, setProcessOpen] = useState(false);
  const taskQuery = useQuery({
    ...taskMessagesOptions(taskId ?? ""),
    enabled: canFetchTaskMessages && (!message || processOpen),
  });
  const historyProcess: HistoryProcess | undefined = historical && message && canFetchTaskMessages
    ? {
        onOpenChange: setProcessOpen,
        loading: taskQuery.isPending,
        failed: taskQuery.isError,
        retry: () => { void taskQuery.refetch(); },
      }
    : undefined;
  return { processOpen, taskMessages: taskQuery.data, historyProcess };
}

/** Keep the closed history header independent of cached steps and badges. */
export function HistoryProcessHeader({
  historyProcess,
  children,
}: {
  historyProcess?: HistoryProcess;
  children: ReactNode;
}) {
  const { t } = useT("chat");
  return historyProcess
    ? <span className="shrink-0">{t(($) => $.message_list.process_history)}</span>
    : <>{children}</>;
}

export function HistoryProcessContent({
  historyProcess,
  itemCount,
  children,
}: {
  historyProcess?: HistoryProcess;
  itemCount: number;
  children: ReactNode;
}) {
  const { t } = useT("chat");
  if (historyProcess?.loading) {
    return <div role="status">{t(($) => $.message_list.process_loading)}</div>;
  }
  if (historyProcess?.failed) {
    return (
      <Button variant="ghost" size="sm" onClick={historyProcess.retry}>
        {t(($) => $.message_list.process_retry)}
      </Button>
    );
  }
  if (historyProcess && itemCount === 0) {
    return <div>{t(($) => $.message_list.process_empty)}</div>;
  }
  return <>{children}</>;
}
