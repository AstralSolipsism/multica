"use client";

import { cn } from "@multica/ui/lib/utils";
import { useT } from "../../../i18n";

export const ADD_BG = "bg-[oklch(0.94_0.07_150)] dark:bg-[oklch(0.34_0.07_150/0.55)]";
export const DEL_BG = "bg-[oklch(0.945_0.05_22)] dark:bg-[oklch(0.36_0.09_22/0.5)]";

export function WikiDiffLegend() {
  const { t } = useT("engineering");
  return (
    <div className="flex items-center gap-3 text-micro text-muted-foreground" data-wiki-diff-legend>
      <span className="inline-flex items-center gap-1"><span className={cn("inline-block size-2 rounded-xs", ADD_BG)} />{t(($) => $.wiki.diffAdded)}</span>
      <span className="inline-flex items-center gap-1"><span className={cn("inline-block size-2 rounded-xs", DEL_BG)} />{t(($) => $.wiki.diffRemoved)}</span>
      <span className="inline-flex items-center gap-1"><span className="inline-block size-2 rounded-xs border border-[oklch(0.75_0.15_80)] bg-[oklch(0.96_0.03_80)] dark:bg-[oklch(0.3_0.05_80/0.5)]" />{t(($) => $.wiki.diffModified)}</span>
    </div>
  );
}
