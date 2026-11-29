"use client";

import type { ReactNode } from "react";
import type { RuntimeThinkingAdapt } from "@multica/core/types";
import { useT } from "../i18n";
import { thinkingAdaptSubtitle } from "./thinking-adapt";

interface ThinkingAdaptItemWrapperProps {
  selected: boolean;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}

export function ThinkingAdaptItem({
  selected,
  adaptSupported,
  adaptSnapshot,
  onSelect,
  render,
}: {
  selected: boolean;
  adaptSupported: boolean;
  adaptSnapshot: RuntimeThinkingAdapt | null;
  onSelect: () => void;
  render: (props: ThinkingAdaptItemWrapperProps) => ReactNode;
}) {
  const { t } = useT("fork-ui");
  const { t: tq } = useT("quota");
  return render({
    selected,
    disabled: !adaptSupported,
    onClick: onSelect,
    children: (
      <span className="block min-w-0 flex-1 text-left">
        <span className="block truncate text-label font-medium">
          {t(($) => $.agents.thinking_adapt.label)}
        </span>
        <span className="mt-0.5 block text-micro leading-snug text-muted-foreground">
          {adaptSupported
            ? thinkingAdaptSubtitle(adaptSnapshot, tq)
            : t(($) => $.agents.thinking_adapt.upgrade_required)}
        </span>
        {adaptSupported && (
          <span className="mt-0.5 block text-micro leading-snug text-muted-foreground">
            {t(($) => $.agents.thinking_adapt.description)}
          </span>
        )}
      </span>
    ),
  });
}
