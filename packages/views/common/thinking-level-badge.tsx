"use client";

import { useMemo, type ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@multica/ui/components/ui/tooltip";
import { cn } from "@multica/ui/lib/utils";
import type { TaskMessagePayload } from "@multica/core/types/events";
import { runThinkingLevel } from "@multica/core/chat/thinking-level";
import { useT } from "../i18n";

interface BadgeProps {
  /** Raw task messages of the run (never the merged timeline). */
  messages: readonly TaskMessagePayload[];
  className?: string;
  /** Rendered in front of the chip when the badge is visible (e.g. a " · "). */
  leading?: ReactNode;
  /** Disable when the badge sits inside an already focusable control. */
  focusable?: boolean;
}

function BadgeShell({
  tooltip,
  leading,
  className,
  focusable = true,
  children,
}: {
  tooltip: ReactNode;
  leading?: ReactNode;
  className?: string;
  focusable?: boolean;
  children: ReactNode;
}) {
  return (
    <>
      {leading}
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              tabIndex={focusable ? 0 : undefined}
              className={cn(
                "inline-flex shrink-0 cursor-default items-center gap-0.5 rounded-full border bg-muted/60 px-1.5 py-px font-mono text-micro leading-4 text-muted-foreground",
                className,
              )}
            >
              {children}
            </span>
          }
        />
        <TooltipContent className="flex-col items-start gap-1 font-sans">
          {tooltip}
        </TooltipContent>
      </Tooltip>
    </>
  );
}

/** The run's fixed thinking level, shown for the whole run — tool calls included. */
export function ThinkingLevelBadge({ messages, className, leading, focusable }: BadgeProps) {
  const { t } = useT("thinking");
  const thinking = useMemo(() => runThinkingLevel(messages), [messages]);
  if (!thinking) return null;
  return (
    <BadgeShell tooltip={t(($) => $.tooltip.fixed)} leading={leading} className={className} focusable={focusable}>
      {thinking.level}
    </BadgeShell>
  );
}

/** The post-run rollup kept in the transcript dialog header. */
export function ThinkingRunSummaryBadge({ messages, className, leading, focusable }: BadgeProps) {
  const { t } = useT("thinking");
  const thinking = useMemo(() => runThinkingLevel(messages), [messages]);
  if (!thinking) return null;
  return (
    <BadgeShell tooltip={t(($) => $.tooltip.fixed)} leading={leading} className={className} focusable={focusable}>
      <span className="font-sans">{t(($) => $.summary_fixed, { level: thinking.level })}</span>
    </BadgeShell>
  );
}
