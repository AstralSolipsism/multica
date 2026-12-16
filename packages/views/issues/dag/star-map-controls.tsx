"use client";

import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  CircleDot,
  Layers,
  Link,
  ListTree,
  Network,
} from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@multica/ui/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@multica/ui/components/ui/popover";
import { useTheme } from "@multica/ui/components/common/theme-provider";
import { cn } from "@multica/ui/lib/utils";
import { isImeComposing } from "@multica/core/utils";
import { useT } from "../../i18n";

const font = '[font-family:"Inter",-apple-system,BlinkMacSystemFont,"PingFang_SC","Hiragino_Sans_GB","Noto_Sans_CJK_SC",system-ui,sans-serif]';
const theme = cn(
  "[color-scheme:dark] [--smc-glass:rgba(16,19,27,0.74)] [--smc-solid:#11141d]",
  "[--smc-hover:rgba(255,255,255,0.055)] [--smc-active:rgba(255,255,255,0.11)]",
  "[--smc-border:rgba(255,255,255,0.08)] [--smc-border-strong:rgba(255,255,255,0.15)]",
  "[--smc-ink:#f1f5f9] [--smc-ink-secondary:#94a3b8] [--smc-ink-tertiary:#64748b] [--smc-focus:#bae6fd]",
  "[--smc-shadow:0_10px_30px_-6px_rgba(0,0,0,0.5),inset_0_1px_0_rgba(255,255,255,0.06)]",
  "[--smc-active-shadow:0_1px_2px_rgba(0,0,0,0.12)] [--smc-ease-out:cubic-bezier(0.23,1,0.32,1)]",
  "[--smc-brand:linear-gradient(135deg,#f8fafc_0%,#94a3b8_100%)] [--smc-brand-shadow:0_0_8px_rgba(255,255,255,0.35)]",
  "[--smc-manual:linear-gradient(90deg,rgba(148,163,184,0.3),#bae6fd)]",
  "[--smc-todo-border:rgba(226,232,240,0.65)] [--smc-todo-bg:rgba(148,163,184,0.45)]",
  "data-[star-map-theme=light]:[color-scheme:light] data-[star-map-theme=light]:[--smc-glass:rgba(255,255,255,0.8)]",
  "data-[star-map-theme=light]:[--smc-solid:#fff] data-[star-map-theme=light]:[--smc-hover:rgba(15,23,42,0.045)]",
  "data-[star-map-theme=light]:[--smc-active:#fff] data-[star-map-theme=light]:[--smc-border:rgba(15,23,42,0.08)]",
  "data-[star-map-theme=light]:[--smc-border-strong:rgba(15,23,42,0.15)] data-[star-map-theme=light]:[--smc-ink:#0f172a]",
  "data-[star-map-theme=light]:[--smc-ink-secondary:#475569] data-[star-map-theme=light]:[--smc-ink-tertiary:#64748b]",
  "data-[star-map-theme=light]:[--smc-focus:#0369a1] data-[star-map-theme=light]:[--smc-shadow:0_8px_24px_-6px_rgba(15,23,42,0.08),0_1px_2px_rgba(15,23,42,0.04)]",
  "data-[star-map-theme=light]:[--smc-active-shadow:0_1px_3px_rgba(15,23,42,0.08),0_0_0_1px_rgba(15,23,42,0.05)]",
  "data-[star-map-theme=light]:[--smc-brand:linear-gradient(135deg,#0f172a_0%,#475569_100%)]",
  "data-[star-map-theme=light]:[--smc-brand-shadow:none] data-[star-map-theme=light]:[--smc-manual:linear-gradient(90deg,rgba(71,85,105,0.3),#0284c7)]",
  "data-[star-map-theme=light]:[--smc-todo-border:rgba(71,85,105,0.4)] data-[star-map-theme=light]:[--smc-todo-bg:rgba(148,163,184,0.28)]",
);
const island = cn(
  "pointer-events-auto flex min-h-9 min-w-0 items-center rounded-xl border border-[var(--smc-border)] bg-[var(--smc-glass)] p-[3px] text-[var(--smc-ink)] shadow-[var(--smc-shadow)] backdrop-blur-[20px] backdrop-saturate-150 pointer-coarse:min-h-12",
  font,
);
const control = cn(
  "h-7! cursor-pointer border-0! bg-transparent! font-[inherit]! text-[11.5px]! font-medium! whitespace-nowrap text-[var(--smc-ink-secondary)]! [box-shadow:none] transition-[color,background-color,scale]! duration-140! outline-none!",
  "hover:bg-[var(--smc-hover)]! hover:text-[var(--smc-ink)]! focus-visible:outline-solid! focus-visible:outline-2! focus-visible:outline-offset-2! focus-visible:outline-[var(--smc-focus)]! active:scale-[0.97] pointer-coarse:min-h-10! motion-reduce:transition-[color,background-color]! motion-reduce:active:scale-100",
);
const active = "bg-[var(--smc-active)]! text-[var(--smc-ink)]! [box-shadow:var(--smc-active-shadow)]! hover:bg-[var(--smc-active)]!";
const divider = "mx-[3px] h-3.5 w-px flex-none bg-[var(--smc-border)]";
const icon = "size-[13px]! flex-none stroke-[1.7]";
const swatches = {
  manual: "h-0.5 w-3.5 rounded-px [background:var(--smc-manual)]",
  stage: "mr-1.5 size-2 rounded-full border border-[var(--smc-ink-secondary)]",
  wakeup: "h-0.5 w-3.5 bg-[repeating-linear-gradient(90deg,#a78bfa_0_2px,transparent_2px_5px)]",
  mention: "h-0.5 w-3.5 bg-[repeating-linear-gradient(90deg,#94a3b8_0_1.5px,transparent_1.5px_4px)]",
  completed: "mr-1.5 size-2 rounded-xs border border-[var(--smc-ink-tertiary)] bg-[var(--smc-hover)]",
} as const;

export type StarMapLayoutMode = "cluster" | "polar";
export type StarMapFocusIntent = "line" | "chain";
export type StarMapScale = "macro" | "meso" | "linear";

export interface StarMapLayers {
  manual: boolean;
  wakeup: boolean;
  mention: boolean;
  stage: boolean;
  completed: boolean;
}

export interface StarMapSearchResult {
  id: string;
  identifier: string;
  title: string;
}

export interface StarMapControlsProps {
  layout: StarMapLayoutMode;
  onLayoutChange: (layout: StarMapLayoutMode) => void;
  intent: StarMapFocusIntent;
  onIntentChange: (intent: StarMapFocusIntent) => void;
  scale: StarMapScale;
  onScaleChange: (scale: StarMapScale) => void;
  orbiting: boolean;
  onToggleOrbit: () => void;
  linking: boolean;
  onToggleLinking: () => void;
  layers: StarMapLayers;
  onToggleLayer: (key: keyof StarMapLayers) => void;
  query: string;
  onQueryChange: (query: string) => void;
  results: StarMapSearchResult[];
  onLocate: (id: string) => void;
  rootLabel?: string;
  focusLabel?: string;
  onHome: () => void;
  onOpenLegacy: () => void;
  status?: string;
}

export function StarMapControls({
  layout,
  onLayoutChange,
  intent,
  onIntentChange,
  scale,
  onScaleChange,
  orbiting,
  onToggleOrbit,
  linking,
  onToggleLinking,
  layers,
  onToggleLayer,
  query,
  onQueryChange,
  results,
  onLocate,
  rootLabel,
  focusLabel,
  onHome,
  onOpenLegacy,
  status,
}: StarMapControlsProps) {
  const { t } = useT("dag");
  const { resolvedTheme } = useTheme();
  const colorScheme = resolvedTheme === "dark" ? "dark" : "light";
  const searchAnchor = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchSelection, setSearchSelection] = useState("");
  const searchVisible = searchOpen && query.trim().length > 0;
  const resultValue = (result: StarMapSearchResult) =>
    `${result.id} ${result.identifier} ${result.title}`;
  const selection =
    searchSelection && results.some((result) => resultValue(result) === searchSelection)
      ? searchSelection
      : results[0]
        ? resultValue(results[0])
        : "";
  useEffect(() => {
    searchInput.current?.setAttribute("aria-expanded", String(searchVisible));
  }, [searchVisible]);

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchSelection("");
  };

  const locate = (id: string) => {
    onLocate(id);
    closeSearch();
  };

  const allSpaceLabel = t(($) => $.star_map.all_space);
  const searchLabel = t(($) => $.star_map.search_placeholder);
  const layoutOptions = [
    { value: "cluster", label: t(($) => $.star_map.layout_cluster) },
    { value: "polar", label: t(($) => $.star_map.layout_polar) },
  ] satisfies { value: StarMapLayoutMode; label: string }[];
  const intentOptions = [
    { value: "line", label: t(($) => $.star_map.intent_line) },
    { value: "chain", label: t(($) => $.star_map.intent_chain) },
  ] satisfies { value: StarMapFocusIntent; label: string }[];
  const scaleOptions = [
    { value: "macro", label: t(($) => $.star_map.macro), icon: Network },
    { value: "meso", label: t(($) => $.star_map.meso), icon: CircleDot },
    { value: "linear", label: t(($) => $.star_map.linear), icon: ListTree },
  ] satisfies { value: StarMapScale; label: string; icon: typeof Network }[];
  const layerOptions = [
    {
      key: "manual",
      label: t(($) => $.star_map.layer_manual),
      swatch: "manual",
    },
    {
      key: "stage",
      label: t(($) => $.star_map.layer_stage),
      swatch: "stage",
    },
    {
      key: "wakeup",
      label: t(($) => $.star_map.layer_wakeup),
      swatch: "wakeup",
    },
    {
      key: "mention",
      label: t(($) => $.star_map.layer_mention),
      swatch: "mention",
    },
    {
      key: "completed",
      label: t(($) => $.star_map.layer_completed),
      swatch: "completed",
    },
  ] satisfies { key: keyof StarMapLayers; label: string; swatch: keyof typeof swatches }[];

  return (
    <div
      className={cn(theme, font, "pointer-events-none absolute inset-0 z-20 overflow-visible text-[12px] leading-[1.4] text-[var(--smc-ink)] antialiased")}
      data-star-map-theme={colorScheme}
    >
      <header className="pointer-events-none absolute top-3 right-3.5 left-3.5 flex flex-wrap max-w-[calc(100%_-_28px)] items-center justify-between gap-2.5 @max-[1120px]:flex-wrap @max-[760px]:top-2 @max-[760px]:right-2 @max-[760px]:left-2 @max-[760px]:max-w-[calc(100%_-_16px)] @max-[760px]:gap-[7px]">
        <div className={cn(island, "[flex:1_1_180px] gap-[7px] max-w-[620px] overflow-hidden pr-[9px] pl-[11px] @max-[1120px]:[flex-basis:140px] @max-[760px]:[flex-basis:100px] @max-[540px]:[flex-basis:80px] @max-[540px]:pl-1")}>
          <span className="size-2 flex-none rounded-full [background:var(--smc-brand)] shadow-[var(--smc-brand-shadow)] @max-[540px]:hidden" aria-hidden />
          <nav className="flex min-w-0 items-center gap-[3px] overflow-hidden whitespace-nowrap" aria-label={allSpaceLabel}>
            <Button type="button" variant="ghost" size="sm" className={cn(control, "h-7! min-h-7! flex-none px-1.5! text-[12px]! font-[450]!")} aria-label={allSpaceLabel} onClick={onHome}>
              {allSpaceLabel}
            </Button>
            {rootLabel && (
              <>
                <ChevronRight className="size-3 flex-none text-[var(--smc-ink-tertiary)] opacity-65 @max-[540px]:hidden" aria-hidden />
                <span className="min-w-0 truncate px-1 font-medium text-[var(--smc-ink-secondary)] @max-[540px]:hidden" aria-current={focusLabel ? undefined : "page"} title={rootLabel}>
                  {rootLabel}
                </span>
              </>
            )}
            {focusLabel && (
              <>
                <ChevronRight className="size-3 flex-none text-[var(--smc-ink-tertiary)] opacity-65 @max-[540px]:hidden" aria-hidden />
                <span className="min-w-0 truncate px-1 font-semibold text-[var(--smc-ink)]" aria-current="page" title={focusLabel}>
                  {focusLabel}
                </span>
              </>
            )}
          </nav>
        </div>

        <div className={cn(island, "flex-none gap-1 @max-[1120px]:order-3 @max-[1120px]:mx-auto @max-[540px]:max-w-full @max-[540px]:flex-wrap @max-[540px]:justify-center")}>
          <div className="flex min-w-0 items-center gap-px @max-[540px]:flex-auto @max-[540px]:justify-center" role="group" aria-label={layoutOptions.map((option) => option.label).join(" / ")}>
            {layoutOptions.map((option) => (
              <Button key={option.value} type="button" variant="ghost" size="sm" className={cn(control, "rounded-md! px-[9px]! @max-[540px]:flex-auto @max-[540px]:px-[7px]!", layout === option.value && active)} aria-label={option.label} aria-pressed={layout === option.value} onClick={() => onLayoutChange(option.value)}>
                {option.label}
              </Button>
            ))}
          </div>
          <span className={cn(divider, "@max-[540px]:hidden")} aria-hidden />
          <div className="flex min-w-0 items-center gap-px @max-[540px]:flex-auto @max-[540px]:justify-center" role="group" aria-label={intentOptions.map((option) => option.label).join(" / ")}>
            {intentOptions.map((option) => (
              <Button key={option.value} type="button" variant="ghost" size="sm" className={cn(control, "rounded-md! px-[9px]! @max-[540px]:flex-auto @max-[540px]:px-[7px]!", intent === option.value && active)} aria-label={option.label} aria-pressed={intent === option.value} onClick={() => onIntentChange(option.value)}>
                {option.label}
              </Button>
            ))}
          </div>
        </div>

        <div className={cn(island, "flex-none gap-[3px] px-1 ml-auto")}>
          <div ref={searchAnchor} className="relative flex min-w-0 items-center">
            <Popover
              open={searchVisible}
              onOpenChange={(open, details) => {
                if (open) {
                  setSearchOpen(true);
                  return;
                }
                if (
                  details.reason === "outside-press" &&
                  searchAnchor.current?.contains(details.event.target as Node | null)
                ) {
                  return;
                }
                closeSearch();
              }}
            >
              <Command
                shouldFilter={false}
                loop
                value={selection}
                onValueChange={setSearchSelection}
                className="relative h-auto! w-[146px] overflow-visible rounded-md! bg-transparent! p-0! text-[var(--smc-ink)] transition-[width] duration-180 ease-[var(--smc-ease-out)] focus-within:w-[196px] @max-[760px]:w-[min(150px,32vw)] @max-[760px]:focus-within:w-[min(150px,32vw)] @max-[540px]:w-10 @max-[540px]:focus-within:w-[min(150px,38vw)] motion-reduce:transition-[border-color,background-color] motion-reduce:focus-within:w-[146px] [&_[data-slot=command-input-wrapper]]:p-0 [&_[data-slot=input-group]]:h-7! [&_[data-slot=input-group]]:rounded-md! [&_[data-slot=input-group]]:border-transparent [&_[data-slot=input-group]]:bg-[var(--smc-hover)] [&_[data-slot=input-group]]:shadow-none [&_[data-slot=input-group]]:focus-within:border-[var(--smc-border-strong)] [&_[data-slot=input-group]]:focus-within:bg-[var(--smc-solid)] [&_[data-slot=input-group-addon]]:gap-0 [&_[data-slot=input-group-addon]]:py-0 [&_[data-slot=input-group-addon]]:text-[var(--smc-ink-tertiary)] [&_svg]:size-3 pointer-coarse:[&_[data-slot=input-group]]:h-10!"
              >
                <CommandInput
                  ref={searchInput}
                  aria-label={searchLabel}
                  placeholder={searchLabel}
                  autoComplete="off"
                  value={query}
                  onValueChange={(value) => {
                    onQueryChange(value);
                    setSearchOpen(true);
                  }}
                  onFocus={() => setSearchOpen(true)}
                  onClick={() => setSearchOpen(true)}
                  onKeyDown={(event) => {
                    if (isImeComposing(event)) return;
                    if (event.key === "Escape" && searchVisible) {
                      event.preventDefault();
                      event.stopPropagation();
                      closeSearch();
                      return;
                    }
                    if (
                      !searchVisible &&
                      (event.key === "ArrowDown" || event.key === "ArrowUp")
                    ) {
                      setSearchOpen(true);
                    }
                  }}
                  className="h-7! min-w-0 flex-1 appearance-none rounded-none border-0 bg-transparent pr-2 pl-[5px] text-[11.5px] leading-[26px] text-[var(--smc-ink)] outline-none placeholder:text-[var(--smc-ink-tertiary)] placeholder:opacity-100 @max-[540px]:pr-0 @max-[540px]:text-transparent @max-[540px]:placeholder:text-transparent @max-[540px]:focus:pr-2 @max-[540px]:focus:text-[var(--smc-ink)] @max-[540px]:focus:placeholder:text-[var(--smc-ink-tertiary)] pointer-coarse:h-10! pointer-coarse:leading-[38px] [&::-webkit-search-cancel-button]:hidden"
                />
                <PopoverContent
                  anchor={searchAnchor}
                  align="end"
                  sideOffset={8}
                  initialFocus={false}
                  finalFocus={false}
                  data-star-map-theme={colorScheme}
                  className={cn(theme, font, "z-40 max-h-[min(280px,calc(100vh-80px))] w-[min(288px,calc(100vw-28px))] gap-0 overflow-y-auto overscroll-contain rounded-xl border border-[var(--smc-border-strong)] bg-[var(--smc-solid)] p-1 text-[12px] text-[var(--smc-ink)] shadow-[var(--smc-shadow)] ring-0 data-open:animate-none! data-closed:animate-none!")}
                  aria-label={searchLabel}
                >
                  <CommandList className="flex max-h-none flex-col gap-px overflow-visible" aria-label={searchLabel}>
                    <CommandEmpty role="status" className="px-2.5 py-3 text-[12px] text-[var(--smc-ink-secondary)]">
                      {t(($) => $.star_map.no_results)}
                    </CommandEmpty>
                    {results.map((result) => (
                      <CommandItem
                        key={result.id}
                        value={resultValue(result)}
                        aria-label={`${result.identifier} ${result.title}`}
                        onSelect={() => locate(result.id)}
                        className="min-h-[34px] w-full cursor-pointer gap-2 rounded-md bg-transparent px-2 py-1.5 text-[12px] text-[var(--smc-ink)] transition-colors duration-120 outline-none hover:bg-[var(--smc-hover)] hover:text-[var(--smc-ink)] data-selected:bg-[var(--smc-hover)]! data-selected:text-[var(--smc-ink)]! pointer-coarse:min-h-10 [&>svg]:hidden"
                      >
                        <span className="min-w-[46px] flex-none font-mono text-[11px] text-[var(--smc-ink-secondary)]">{result.identifier}</span>
                        <span className="min-w-0 truncate">{result.title}</span>
                      </CommandItem>
                    ))}
                  </CommandList>
                </PopoverContent>
              </Command>
            </Popover>
          </div>
          <span className={divider} aria-hidden />
          <Button type="button" variant="ghost" size="sm" className={cn(control, "gap-[5px] rounded-md! px-2!", orbiting && active)} aria-label={t(($) => $.star_map.orbit)} aria-pressed={orbiting} onClick={onToggleOrbit}>
            <CircleDot className={icon} aria-hidden />
            <span className="@max-[760px]:hidden">{t(($) => $.star_map.orbit)}</span>
          </Button>
          <Button type="button" variant="ghost" size="sm" className={cn(control, "gap-[5px] rounded-md! px-2!", linking && active)} aria-label={t(($) => $.star_map.link)} aria-pressed={linking} onClick={onToggleLinking}>
            <Link className={icon} aria-hidden />
            <span className="@max-[760px]:hidden">{t(($) => $.star_map.link)}</span>
          </Button>
          <Button type="button" variant="ghost" size="sm" className={cn(control, "gap-[5px] rounded-md! px-2!")} aria-label={t(($) => $.star_map.legacy)} onClick={onOpenLegacy}>
            <ListTree className={icon} aria-hidden />
            <span className="@max-[760px]:hidden">{t(($) => $.star_map.legacy)}</span>
          </Button>
        </div>
      </header>

      <div className="pointer-events-none absolute right-3.5 bottom-3.5 left-3.5 flex max-w-[calc(100%_-_28px)] items-end justify-between gap-2.5 @max-[760px]:right-2 @max-[760px]:bottom-2 @max-[760px]:left-2 @max-[760px]:max-w-[calc(100%_-_16px)] @max-[760px]:flex-wrap-reverse @max-[760px]:gap-[7px]">
        <div className={cn(island, "flex-[0_1_auto] gap-0.5 pr-1.5 pl-[5px] @max-[760px]:max-w-full")}>
          <Popover>
            <PopoverTrigger render={<Button type="button" variant="ghost" size="sm" className={cn(control, "gap-[5px] rounded-md! px-2!")} aria-label={t(($) => $.star_map.layers)} />}>
              <Layers className={icon} aria-hidden />
              <span>{t(($) => $.star_map.layers)}</span>
            </PopoverTrigger>
            <PopoverContent
              side="top"
              align="start"
              sideOffset={8}
              data-star-map-theme={colorScheme}
              className={cn(theme, font, "w-56 max-w-[calc(100vw-28px)] gap-0.5 rounded-xl border border-[var(--smc-border-strong)] bg-[var(--smc-solid)] p-[5px] text-[12px] text-[var(--smc-ink)] shadow-[var(--smc-shadow)] ring-0")}
              aria-label={t(($) => $.star_map.layers)}
            >
              <div className="px-2 pt-[5px] pb-[7px] text-[11px] font-semibold text-[var(--smc-ink-secondary)]">
                {t(($) => $.star_map.layers)}
              </div>
              {layerOptions.map((option) => (
                <Button
                  key={option.key}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={cn(control, "min-h-[34px] w-full justify-start gap-[9px] rounded-md! px-2 py-[5px] text-[12px]! pointer-coarse:min-h-10", layers[option.key] && "text-[var(--smc-ink)]!")}
                  aria-label={option.label}
                  aria-pressed={layers[option.key]}
                  onClick={() => onToggleLayer(option.key)}
                >
                  <span className={cn("inline-block flex-none", swatches[option.swatch])} aria-hidden />
                  <span>{option.label}</span>
                  <Check className={cn("ml-auto size-[13px]! opacity-0 transition-opacity duration-120 motion-reduce:transition-[color,background-color,opacity]", layers[option.key] && "opacity-100")} aria-hidden />
                </Button>
              ))}
            </PopoverContent>
          </Popover>
          <span className={divider} aria-hidden />
          <div className="flex min-w-0 items-center gap-2.5 px-1 text-[11px] whitespace-nowrap text-[var(--smc-ink-secondary)] @max-[1120px]:gap-[7px] @max-[760px]:gap-2" aria-label={status}>
            <span className="inline-flex items-center gap-[5px] @max-[540px]:gap-[3px] @max-[540px]:text-[0px]">
              <span className="inline-block size-[7px] flex-none rounded-full bg-[#34d399] shadow-[0_0_7px_rgba(52,211,153,0.65)] @max-[540px]:size-[9px]" aria-hidden />
              {t(($) => $.star_map.legend_running)}
            </span>
            <span className="inline-flex items-center gap-[5px] @max-[540px]:gap-[3px] @max-[540px]:text-[0px]">
              <span className="inline-block size-[7px] flex-none rounded-full border border-[#c4b5fd] bg-[#a78bfa] shadow-[0_0_0_2px_rgba(167,139,250,0.25)] @max-[540px]:size-[9px]" aria-hidden />
              {t(($) => $.star_map.legend_review)}
            </span>
            <span className="inline-flex items-center gap-[5px] @max-[540px]:gap-[3px] @max-[540px]:text-[0px]">
              <span className="inline-block size-[7px] flex-none rounded-xs bg-[#fb923c] @max-[540px]:size-[9px]" aria-hidden />
              {t(($) => $.star_map.legend_blocked)}
            </span>
            <span className="inline-flex items-center gap-[5px] @max-[540px]:gap-[3px] @max-[540px]:text-[0px]">
              <span className="inline-block size-[7px] flex-none rounded-full border border-[var(--smc-todo-border)] bg-[var(--smc-todo-bg)] @max-[540px]:size-[9px]" aria-hidden />
              {t(($) => $.star_map.legend_todo)}
            </span>
          </div>
          {status && <span className="max-w-[180px] truncate border-l border-[var(--smc-border)] px-1.5 text-[11px] text-[var(--smc-ink-secondary)] @max-[760px]:hidden" role="status">{status}</span>}
        </div>

        <div className={cn(island, "flex-none gap-0.5 px-1 @max-[760px]:ml-auto")} role="group" aria-label={scaleOptions.map((option) => option.label).join(" / ")}>
          {scaleOptions.map((option) => {
            const Icon = option.icon;
            return (
              <Button key={option.value} type="button" variant="ghost" size="sm" className={cn(control, "gap-[5px] rounded-md! px-[9px]! text-[11px]! @max-[540px]:px-[7px]!", scale === option.value && active)} aria-label={option.label} aria-pressed={scale === option.value} onClick={() => onScaleChange(option.value)}>
                <Icon className={cn(icon, "size-3! @max-[540px]:hidden")} aria-hidden />
                <span>{option.label}</span>
              </Button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
