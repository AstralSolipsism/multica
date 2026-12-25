"use client";

import type { InspirationCategory } from "@multica/core/api";
import { X } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";

export function inspirationCategoryName(path: string): string {
  return path.split("/").at(-1) || path;
}

export function inspirationCategoryRootHue(path: string, categories: InspirationCategory[]): number | undefined {
  const match = categories.find((category) => category.path === path);
  if (!match) return undefined;
  let current: InspirationCategory = match;
  while (current.parent) {
    const parentRef = current.parent;
    const parent = categories.find(
      (category) => category.id === parentRef || category.path === parentRef,
    );
    if (!parent) break;
    current = parent;
  }
  return current.hue;
}

export function InspirationCategoryTag({
  path,
  categories,
  fullPath = false,
  onRemove,
  removeLabel,
  disabled = false,
}: {
  path: string;
  categories: InspirationCategory[];
  fullPath?: boolean;
  onRemove?: () => void;
  removeLabel?: string;
  disabled?: boolean;
}) {
  const hue = inspirationCategoryRootHue(path, categories);
  return (
    <span
      title={path}
      className={cn(
        "inline-flex h-5 min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap rounded-md border px-1.5 text-caption text-foreground",
        fullPath && "h-6",
        hue === undefined && "border-border bg-muted text-muted-foreground",
        onRemove && "h-6 pl-2 pr-1",
      )}
      style={hue === undefined ? undefined : {
        backgroundColor: `hsl(${hue} 45% 52% / .13)`,
        borderColor: `hsl(${hue} 45% 52% / .30)`,
      }}
    >
      <span
        className={cn("size-1.5 shrink-0 rounded-[2px]", hue === undefined && "bg-muted-foreground/60")}
        style={hue === undefined ? undefined : { backgroundColor: `hsl(${hue} 45% 52%)` }}
        aria-hidden="true"
      />
      <span className="min-w-0 truncate">{fullPath ? path : inspirationCategoryName(path)}</span>
      {onRemove ? (
        <button
          type="button"
          className="grid size-4 shrink-0 place-items-center rounded text-muted-foreground hover:bg-background/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          onClick={onRemove}
          disabled={disabled}
          aria-label={removeLabel}
        >
          <X className="size-3" aria-hidden="true" />
        </button>
      ) : null}
    </span>
  );
}

export function InspirationCategoryTags({
  paths,
  categories,
  fullPath = false,
  max,
}: {
  paths: string[];
  categories: InspirationCategory[];
  fullPath?: boolean;
  max?: number;
}) {
  const { t } = useT("inspiration");
  if (paths.length === 0) {
    return (
      <span className="inline-flex h-5 items-center gap-1.5 rounded-md border border-dashed border-muted-foreground/50 px-1.5 text-caption text-muted-foreground">
        <span className="size-1.5 rounded-[2px] border border-muted-foreground" aria-hidden="true" />
        {t(($) => $.gallery.uncategorized)}
      </span>
    );
  }
  const visible = max === undefined ? paths : paths.slice(0, max);
  const hidden = paths.slice(visible.length);
  return (
    <>
      {visible.map((path) => (
        <InspirationCategoryTag key={path} path={path} categories={categories} fullPath={fullPath} />
      ))}
      {hidden.length > 0 ? (
        <span
          className="inline-flex h-5 shrink-0 items-center rounded-md bg-muted px-1.5 text-caption text-muted-foreground"
          title={hidden.join(" / ")}
        >
          {t(($) => $.gallery.more_categories, { count: hidden.length })}
        </span>
      ) : null}
    </>
  );
}
