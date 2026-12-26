"use client";

import { useId, type ComponentProps } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  api,
  inspirationKeys,
  InspirationPurposeSchema,
  type InspirationCard,
  type InspirationItemDetail,
  type InspirationItemList,
  type InspirationPurpose,
} from "@multica/core/api";
import { Button } from "@multica/ui/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@multica/ui/components/ui/tooltip";
import { AlertCircle, Clock3, Lock, Palette, Wrench } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { toast } from "sonner";
import { useT } from "../i18n";
import { inspirationErrorMessage } from "./errors";
import { formatInspirationDuration } from "./format";
import { useItemUndoToastOptions } from "./use-inspiration-undo";

const purposes = InspirationPurposeSchema.options;
const icons = { reference: Palette, technique: Wrench };

function PurposeButton({ purpose, pressed, children, ...props }: ComponentProps<typeof Button> & {
  purpose: InspirationPurpose;
  pressed: boolean;
}) {
  const { t } = useT("inspiration");
  const Icon = icons[purpose];
  return (
    <Tooltip>
      <TooltipTrigger render={
        <Button type="button" size="sm" variant={pressed ? "brandSubtle" : "outline"} aria-pressed={pressed} {...props}>
          <Icon className={cn("size-3.5", pressed && "text-brand")} aria-hidden />
          {t(($) => $.gallery.purpose[purpose])}
          {children}
        </Button>
      } />
      <TooltipContent>{t(($) => $.gallery.purpose_hint[purpose])}</TooltipContent>
    </Tooltip>
  );
}

export function InspirationPurposeFilter({ value, onChange, counts, loading }: {
  value: InspirationPurpose | undefined;
  onChange: (value: InspirationPurpose | undefined) => void;
  counts: InspirationItemList["purpose_counts"];
  loading: boolean;
}) {
  const { t, i18n } = useT("inspiration");
  return (
    <div className="flex shrink-0 gap-2 max-sm:w-full" role="group" aria-label={t(($) => $.gallery.purpose_label)}>
      {purposes.map((purpose) => {
        const pressed = purpose === value;
        const count = counts?.[purpose];
        return (
          <PurposeButton
            key={purpose}
            purpose={purpose}
            pressed={pressed}
            className={cn("h-8 max-sm:flex-1 max-sm:px-1.5", !pressed && count === 0 && "text-muted-foreground")}
            onClick={() => onChange(pressed ? undefined : purpose)}
          >
            {loading ? (
              <span className="h-2.5 w-[18px] rounded-full bg-muted" aria-hidden />
            ) : count !== undefined && (
              <span className={cn("text-caption tabular-nums", pressed ? "text-brand" : "text-muted-foreground")}>
                {count.toLocaleString(i18n.language)}
              </span>
            )}
          </PurposeButton>
        );
      })}
    </div>
  );
}

export function InspirationPurposeMarks({ item, active }: {
  item: InspirationCard;
  active: InspirationPurpose | undefined;
}) {
  const { t } = useT("inspiration");
  const showDuration = item.content_type === "video" && !item.slice;
  if (!item.purposes.length && !showDuration) return null;
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted-foreground">
      {purposes.filter((purpose) => item.purposes.includes(purpose)).map((purpose) => {
        const Icon = icons[purpose];
        return (
          <span key={purpose} className={cn("inline-flex items-center gap-1", active === purpose && "font-medium text-foreground")}>
            <Icon className="size-3.5" aria-hidden />
            {t(($) => $.gallery.purpose[purpose])}
          </span>
        );
      })}
      {showDuration && (
        <span className="ml-auto inline-flex items-center gap-1 first:ml-0">
          <Clock3 className="size-3" aria-hidden />{formatInspirationDuration(item.duration_seconds)}
        </span>
      )}
    </div>
  );
}

export function PurposeSection({ workspaceId, detail, isAdmin }: {
  workspaceId: string;
  detail: InspirationItemDetail;
  isAdmin: boolean;
}) {
  const { t, i18n } = useT("inspiration");
  const hintId = useId();
  const queryClient = useQueryClient();
  const undoOptions = useItemUndoToastOptions(workspaceId);
  const selected = detail.purposes;
  const update = useMutation({
    mutationFn: (next: InspirationPurpose[]) =>
      api.updateInspirationItemPurposes(workspaceId, detail.platform, detail.platform_item_id, next),
    onSuccess: (operation, next) => {
      const names = new Intl.ListFormat(i18n.language).format(next.map((key) => t(($) => $.gallery.purpose[key])));
      toast.success(t(($) => $.player.purposes_updated, { names }), undoOptions(operation.operation_id));
      return queryClient.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
    },
  });
  return (
    <section className="mt-4">
      <div className="mb-2 flex min-h-7 items-center justify-between gap-3">
        <h3 className="text-label font-semibold text-muted-foreground">{t(($) => $.player.purposes)}</h3>
        {detail.purposes_pinned && (
          <span className="inline-flex items-center gap-1 text-caption text-muted-foreground" title={t(($) => $.player.purposes_pinned_hint)}>
            <Lock className="size-3" aria-hidden />
            {t(($) => $.player.purposes_pinned)}
          </span>
        )}
      </div>
      <div className="flex flex-wrap gap-2" aria-busy={update.isPending}>
        {purposes.map((purpose) => {
          const pressed = selected.includes(purpose);
          if (!isAdmin) {
            const Icon = icons[purpose];
            return pressed && (
              <span key={purpose} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-brand/28 bg-brand/7 px-2.5 text-label dark:border-brand/45 dark:bg-brand/12">
                <Icon className="size-3.5 text-brand" aria-hidden />
                {t(($) => $.gallery.purpose[purpose])}
              </span>
            );
          }
          const locked = pressed && selected.length === 1;
          return (
            <PurposeButton
              key={purpose}
              purpose={purpose}
              pressed={pressed}
              className={cn("h-7 rounded-md px-2.5 aria-disabled:cursor-not-allowed", !pressed && "text-muted-foreground")}
              disabled={update.isPending}
              aria-disabled={locked || undefined}
              aria-describedby={locked ? hintId : undefined}
              onClick={locked ? undefined : () => update.mutate(purposes.filter((key) =>
                key === purpose ? !pressed : selected.includes(key),
              ))}
            />
          );
        })}
        {!isAdmin && selected.length === 0 && (
          <span className="text-label text-muted-foreground">{t(($) => $.player.purposes_none)}</span>
        )}
      </div>
      {isAdmin && selected.length === 1 && (
        <p id={hintId} className="mt-1.5 text-caption text-muted-foreground">{t(($) => $.player.purposes_min)}</p>
      )}
      {update.isError && (
        <p role="alert" className="mt-2 flex gap-1.5 text-label text-destructive">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          {inspirationErrorMessage(update.error, t(($) => $.player.purposes_failed), t(($) => $.common.admin_required))}
        </p>
      )}
    </section>
  );
}
