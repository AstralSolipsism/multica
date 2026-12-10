import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@multica/ui/components/ui/button";
import {
  CollapsibleContent,
  CollapsibleTrigger,
} from "@multica/ui/components/ui/collapsible";
import { TruncatedTooltip } from "@multica/ui/components/common/truncated-tooltip";
import { ChevronRight } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { isTaskMessageTaskId, taskMessagesOptions } from "@multica/core/chat/queries";
import type { ChatMessage } from "@multica/core/types";
import type { ChatTimelineItem } from "@multica/core/chat";
import { traceEventSummary } from "../../common/task-transcript/trace-event-presenter";
import { useT } from "../../i18n";
import { liftLatestNarration } from "../lib/copy-text";

export interface HistoryProcess {
  onOpenChange: (open: boolean) => void;
  loading: boolean;
  failed: boolean;
  retry: () => void;
}

/** History transcripts stay lazy unless a fold or surface telemetry needs them. */
export function useHistoryProcess(
  taskId: string | null,
  message: ChatMessage | undefined,
  telemetryRequired = false,
) {
  const canFetchTaskMessages = isTaskMessageTaskId(taskId);
  const [processOpen, setProcessOpen] = useState(false);
  const taskQuery = useQuery({
    ...taskMessagesOptions(taskId ?? ""),
    enabled: canFetchTaskMessages && (!message || processOpen || telemetryRequired),
  });
  const historyProcess: HistoryProcess | undefined = message && canFetchTaskMessages
    ? {
        onOpenChange: setProcessOpen,
        loading: taskQuery.isPending,
        failed: taskQuery.isError,
        retry: () => { void taskQuery.refetch(); },
      }
    : undefined;
  return { processOpen, taskMessages: taskQuery.data, historyProcess };
}

export function useProcessFold(
  isStreaming: boolean | undefined,
  historyProcess: HistoryProcess | undefined,
) {
  // The streaming summary makes the fold useful while collapsed. Preserve a
  // reader's explicit expansion across chunks, then collapse on settlement.
  const [open, setOpen] = useState(false);
  const wasStreaming = useRef(!!isStreaming);
  useEffect(() => {
    if (wasStreaming.current && !isStreaming) setOpen(false);
    wasStreaming.current = !!isStreaming;
  }, [isStreaming]);
  return {
    open,
    onOpenChange(next: boolean) {
      setOpen(next);
      historyProcess?.onOpenChange(next);
    },
  };
}

export function splitStreamingNarration(
  middle: ChatTimelineItem[],
  isStreaming: boolean | undefined,
  finalLength: number,
): { fold: ChatTimelineItem[]; narration: ChatTimelineItem[] } {
  // No trailing answer means the latest narration is the line the reader must
  // act on. Earlier narration remains inspectable inside the process fold.
  return isStreaming && finalLength === 0
    ? liftLatestNarration(middle)
    : { fold: middle, narration: [] };
}

export function ProcessFoldTrigger({
  items,
  isStreaming,
  stepCount,
  historyProcess,
  open,
}: {
  items: ChatTimelineItem[];
  isStreaming?: boolean;
  stepCount?: number;
  historyProcess?: HistoryProcess;
  open: boolean;
}) {
  const { t } = useT("chat");
  const { t: tAgents } = useT("agents");
  const displayedStepCount = stepCount ?? items.length;

  // Results and narration must not replace the latest actionable tool summary.
  let latestItem: ChatTimelineItem | undefined;
  if (isStreaming) {
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]!;
      if (item.type !== "tool_result" && item.type !== "text") {
        latestItem = item;
        break;
      }
    }
  }
  const latestLabel = latestItem?.type === "tool_use" ? latestItem.tool ?? "" : "";
  const latestSummary = latestItem
    ? traceEventSummary(latestItem, {
        morePaths: (path, extraCount) =>
          tAgents(($) => $.transcript.patch_summary_more, { path, extra: extraCount }),
      })
    : "";
  const tooltip = [latestLabel, latestSummary].filter(Boolean).join(" · ");

  return (
    <TruncatedTooltip content={tooltip}>
      <CollapsibleTrigger className="flex h-5 max-w-full min-w-0 items-center gap-1 text-caption text-muted-foreground hover:text-foreground transition-colors">
        <ChevronRight
          className={cn(
            "size-3 shrink-0 transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        <span className="shrink-0">{historyProcess
          ? t(($) => $.message_list.process_history)
          : t(($) => $.message_list.process_steps, { count: displayedStepCount })}</span>
        {(latestLabel || latestSummary) && (
          <>
            <span aria-hidden="true" className="shrink-0">·</span>
            {latestLabel && <span className="max-w-[60%] shrink-0 truncate">{latestLabel}</span>}
            {latestSummary && <span className="min-w-0 truncate">{latestSummary}</span>}
          </>
        )}
      </CollapsibleTrigger>
    </TruncatedTooltip>
  );
}

export function ProcessFoldContent({
  historyProcess,
  itemCount,
  children,
}: {
  historyProcess?: HistoryProcess;
  itemCount: number;
  children: ReactNode;
}) {
  const { t } = useT("chat");
  return (
    <CollapsibleContent>
      <div className="mt-1 rounded-lg border bg-muted/20 p-2 space-y-0.5">
        {historyProcess?.loading ? (
          <div role="status">{t(($) => $.message_list.process_loading)}</div>
        ) : historyProcess?.failed ? (
          <Button variant="ghost" size="sm" onClick={historyProcess.retry}>
            {t(($) => $.message_list.process_retry)}
          </Button>
        ) : historyProcess && itemCount === 0 ? (
          <div>{t(($) => $.message_list.process_empty)}</div>
        ) : children}
      </div>
    </CollapsibleContent>
  );
}
