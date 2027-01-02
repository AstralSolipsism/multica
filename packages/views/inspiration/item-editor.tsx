"use client";

import { createContext, useContext, useEffect, type ReactNode, type Ref } from "react";
import { Button } from "@multica/ui/components/ui/button";
import { Pencil } from "@multica/ui/icons";
import { useT } from "../i18n";

export function ItemEditButton({ ref, label, disabled, onClick }: {
  ref: Ref<HTMLButtonElement>;
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  const { t } = useT("inspiration");
  return (
    <Button
      ref={ref}
      type="button"
      size="xs"
      variant="ghost"
      aria-label={label}
      aria-expanded={false}
      disabled={disabled}
      focusableWhenDisabled
      className="aria-disabled:opacity-50"
      onClick={onClick}
    >
      <Pencil aria-hidden />
      {t(($) => $.common.edit)}
    </Button>
  );
}

function focusItemEditor(panel: HTMLDivElement | null) {
  panel?.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled])")?.focus();
}

export const ItemEditorCancels = createContext<Set<() => void> | null>(null);

export function ItemEditor({ busy, onCancel, children }: {
  busy?: boolean;
  onCancel: () => void;
  children: ReactNode;
}) {
  const cancels = useContext(ItemEditorCancels);
  useEffect(() => {
    cancels?.add(onCancel);
    return () => { cancels?.delete(onCancel); };
  }, [cancels, onCancel]);
  return (
    <div
      ref={focusItemEditor}
      aria-busy={busy}
      className="rounded-lg border border-border bg-background p-2"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onCancel();
      }}
    >
      {children}
    </div>
  );
}
