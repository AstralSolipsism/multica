"use client";

import { useId, useRef, useState, type ComponentProps } from "react";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  api,
  inspirationKeys,
  InspirationPurposeSchema,
  type InspirationCard,
  type InspirationItemDetail,
  type InspirationItemList,
  type InspirationPurpose,
} from "@multica/core/api";
import { patchInspirationPurposes, refreshInspirationPurposes } from "@multica/core/inspiration/purposes";
import { AnimatedHeight } from "@multica/ui/components/ui/animated-height";
import { Button } from "@multica/ui/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@multica/ui/components/ui/tooltip";
import { AlertCircle, Clock3, Lock, Palette, Wrench } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { toast } from "sonner";
import { useT } from "../i18n";
import { inspirationErrorMessage } from "./errors";
import { formatInspirationDuration } from "./format";
import { ItemEditButton, ItemEditor } from "./item-editor";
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
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted-foreground">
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
  const [draft, setDraft] = useState<InspirationPurpose[] | null>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const { platform, platform_item_id: itemId } = detail;
  const errorMessage = (error: Error) =>
    inspirationErrorMessage(error, t(($) => $.player.purposes_failed), t(($) => $.common.admin_required));
  const mutationKey = inspirationKeys.item(workspaceId, platform, itemId);
  const saving = useIsMutating({ mutationKey, exact: true }) > 0;
  const closeEditor = () => {
    setDraft(null);
    requestAnimationFrame(() => editButtonRef.current?.focus());
  };
  const update = useMutation({
    mutationKey,
    mutationFn: (next: InspirationPurpose[]) =>
      api.updateInspirationItemPurposes(workspaceId, platform, itemId, next),
    onMutate: (next) => patchInspirationPurposes(queryClient, workspaceId, detail, next),
    onSuccess: (operation, next) => {
      const names = new Intl.ListFormat(i18n.language).format(next.map((key) => t(($) => $.gallery.purpose[key])));
      toast.success(t(($) => $.player.purposes_updated, { names }), undoOptions(operation.operation_id));
    },
    onError: (error, _next, rollback) => {
      rollback?.();
      if (!editButtonRef.current) toast.error(errorMessage(error));
    },
    onSettled: () => refreshInspirationPurposes(queryClient, workspaceId, platform, itemId),
  });
  // The editor closes in the click render, before the query observer delivers its patch.
  const selected = update.isPending ? update.variables : detail.purposes;
  const editing = isAdmin && draft !== null;
  const unchanged = editing && draft.length === selected.length && draft.every((key) => selected.includes(key));

  return (
    <section className="mt-4">
      <div className="mb-2 flex min-h-7 items-center gap-2">
        <h3 className="text-label font-semibold text-muted-foreground">{t(($) => $.player.purposes)}</h3>
        {(update.isPending || detail.purposes_pinned) && (
          <span className="inline-flex items-center gap-1 text-caption text-muted-foreground" title={t(($) => $.player.purposes_pinned_hint)}>
            <Lock className="size-3" aria-hidden />
            {t(($) => $.player.purposes_pinned)}
          </span>
        )}
        {isAdmin && !editing && (
          <div className="ml-auto">
            <ItemEditButton
              ref={editButtonRef}
              label={t(($) => $.player.edit_purposes)}
              disabled={saving}
              onClick={() => {
                update.reset();
                setDraft(selected);
              }}
            />
          </div>
        )}
      </div>
      <AnimatedHeight>
        {editing ? (
          <ItemEditor onCancel={closeEditor}>
            <div className="flex flex-wrap gap-2" role="group" aria-label={t(($) => $.player.purposes)}>
              {purposes.map((purpose) => {
                const pressed = draft.includes(purpose);
                const locked = pressed && draft.length === 1;
                return (
                  <PurposeButton
                    key={purpose}
                    purpose={purpose}
                    pressed={pressed}
                    className={cn("h-7 rounded-md px-2.5 aria-disabled:cursor-not-allowed", !pressed && "text-muted-foreground")}
                    aria-disabled={locked || undefined}
                    aria-describedby={locked ? hintId : undefined}
                    onClick={locked ? undefined : () => setDraft(purposes.filter((key) =>
                      key === purpose ? !pressed : draft.includes(key),
                    ))}
                  />
                );
              })}
            </div>
            <div className="mt-2 flex items-center justify-end gap-2 border-t border-border pt-2">
              {draft.length <= 1 && (
                <p id={hintId} className="mr-auto text-caption text-muted-foreground">{t(($) => $.player.purposes_min)}</p>
              )}
              <Button type="button" size="xs" variant="ghost" onClick={closeEditor}>
                {t(($) => $.common.cancel)}
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={!draft.length || unchanged || saving}
                onClick={() => {
                  update.mutate(draft);
                  closeEditor();
                }}
              >
                {t(($) => $.common.save)}
              </Button>
            </div>
          </ItemEditor>
        ) : (
          <div className="flex flex-wrap gap-2" aria-busy={saving}>
            {purposes.filter((purpose) => selected.includes(purpose)).map((purpose) => {
              const Icon = icons[purpose];
              return (
                <span key={purpose} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-brand/28 bg-brand/7 px-2.5 text-label dark:border-brand/45 dark:bg-brand/12">
                  <Icon className="size-3.5 text-brand" aria-hidden />
                  {t(($) => $.gallery.purpose[purpose])}
                </span>
              );
            })}
            {!selected.length && (
              <span className="text-label text-muted-foreground">{t(($) => $.player.purposes_none)}</span>
            )}
          </div>
        )}
      </AnimatedHeight>
      {update.isError && (
        <p role="alert" className="mt-2 flex gap-1.5 text-label text-destructive">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          {errorMessage(update.error)}
        </p>
      )}
    </section>
  );
}
