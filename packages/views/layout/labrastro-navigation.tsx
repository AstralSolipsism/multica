"use client";

import { useWorkspacePaths } from "@multica/core/paths";
import { TooltipHint } from "@multica/ui/components/common/tooltip-hint";
import { ExternalLink, Palette } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { AppLink, useNavigation } from "../navigation";
import { externalHttpUrl, openExternal } from "../platform/open-external";
import { isPathWithin, PANEL_ROW_CLASS, PanelLink, panelRowAnchor } from "./panel-nav";
import { routeIconForPath } from "./route-icon-components";

declare global {
  interface ImportMetaEnv {
    readonly VITE_ASSET_WORKSHOP_URL?: string;
  }
  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }
}

function webAssetWorkshopUrl() {
  // Keep the direct reference for Next.js inlining. Desktop can lack process.
  try {
    return process.env.NEXT_PUBLIC_ASSET_WORKSHOP_URL;
  } catch {
    return undefined;
  }
}

function assetWorkshopUrl() {
  const configured = import.meta.env?.VITE_ASSET_WORKSHOP_URL ?? webAssetWorkshopUrl();
  return externalHttpUrl(configured ?? "https://comfy.outlune.com/");
}

const rowClass = "h-7 px-2 text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-foreground";

export function AssetWorkshopButton({ railClass, showLabel = false }: {
  railClass?: string;
  showLabel?: boolean;
}) {
  const { t } = useT("inspiration");
  const url = assetWorkshopUrl();
  if (!url) return null;
  const label = t(($) => $.asset_workshop);
  if (!railClass) {
    return (
      <li>
        <button type="button" {...panelRowAnchor(false)} className={cn(PANEL_ROW_CLASS, rowClass)} onClick={() => openExternal(url)}>
          <Palette className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
        </button>
      </li>
    );
  }
  return (
    <TooltipHint label={label} side="right" delay={showLabel ? undefined : 0}>
      <button type="button" aria-label={label} onClick={() => openExternal(url)}
        className={cn(railClass, showLabel && "size-12 flex-col gap-1")}>
        <Palette className={showLabel ? "size-5" : "size-4"} />
        {showLabel && <span className="max-w-full truncate px-0.5 text-micro leading-[14px]">{label}</span>}
      </button>
    </TooltipHint>
  );
}

export function LabrastroNavigation({ railItemClass }: { railItemClass?: (active: boolean) => string }) {
  const { t } = useT("layout");
  const href = useWorkspacePaths().inspiration();
  const active = isPathWithin(useNavigation().pathname, href);
  const label = t(($) => $.nav.inspiration);
  const Icon = routeIconForPath(href);
  return (
    <>
      {railItemClass ? (
        <TooltipHint label={label} side="right">
          <AppLink href={href} aria-label={label} aria-current={active ? "page" : undefined} className={railItemClass(active)}>
            <Icon className="size-4" />
          </AppLink>
        </TooltipHint>
      ) : (
        <PanelLink href={href} label={label} active={active}
          icon={<Icon className={cn("size-4", !active && "text-muted-foreground")} />}
          className={active ? "h-7 bg-sidebar-accent px-2 font-medium text-sidebar-accent-foreground" : rowClass} />
      )}
      <AssetWorkshopButton railClass={railItemClass?.(false)} />
    </>
  );
}
