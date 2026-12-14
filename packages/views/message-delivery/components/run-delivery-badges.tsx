"use client";

import type { MessageDelivery } from "@multica/core/types";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../../i18n";
import { messageDeliveryStatusKey } from "../copy";
import { deliveryStatusVisual } from "../status-visual";

export type RunBadges = Partial<Record<string, (MessageDelivery & { total: number })[]>> | null | undefined;

// The parent owns the visible batch and both dialogs outside the row link.
export function RunDeliveryBadges({
  runId,
  badges,
  onOpenDelivery,
  onOpenRunList,
}: {
  runId: string;
  badges: RunBadges;
  onOpenDelivery: (delivery: MessageDelivery) => void;
  onOpenRunList: (runId: string) => void;
}) {
  const { t } = useT("message-delivery");
  if (badges === null) {
    return (
      <span
        className="shrink-0 text-micro text-muted-foreground"
        title={t(($) => $.deliveries.run_filter_unsupported)}
      >
        {t(($) => $.deliveries.run_filter_unsupported)}
      </span>
    );
  }
  const shown = badges?.[runId];
  if (!shown?.[0]) return null;
  const overflow = shown[0].total - shown.length;

  return (
    <span className="flex shrink-0 items-center gap-0.5">
      {shown.map((d) => {
        const visual = deliveryStatusVisual(d.status);
        const StatusIcon = visual.icon;
        const statusLabel = t(
          ($) => $.deliveries.status[messageDeliveryStatusKey(d.status)],
        );
        return (
          <button
            key={d.id}
            type="button"
            title={statusLabel}
            aria-label={`${t(($) => $.deliveries.row.open_delivery)}: ${statusLabel}`}
            onClick={(e) => {
              // The run row itself may be an AppLink (create_issue mode) —
              // the badge must not trigger that navigation.
              e.preventDefault();
              e.stopPropagation();
              onOpenDelivery(d);
            }}
            className="rounded-sm p-0.5 hover:bg-accent transition-colors"
          >
            <StatusIcon
              className={cn("h-3.5 w-3.5", visual.color, visual.spin && "animate-spin motion-reduce:animate-none")}
            />
          </button>
        );
      })}
      {overflow > 0 && (
        <button
          type="button"
          aria-label={t(($) => $.deliveries.row.open_run_deliveries)}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onOpenRunList(runId);
          }}
          className="rounded-sm px-1 py-0.5 text-micro text-muted-foreground hover:bg-accent hover:text-foreground transition-colors tabular-nums"
        >
          +{overflow}
        </button>
      )}
    </span>
  );
}
