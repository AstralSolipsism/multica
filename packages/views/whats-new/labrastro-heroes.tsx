"use client";

import type { ReactNode } from "react";
import { Bot, ChevronDown, CircleCheck, Copy, FileText, Folder, Plug } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useLocale, useT } from "../i18n";
import type { WhatsNewHero } from "./heroes";

const ART_SAMPLE = { milestone: "M2", issue: "OL-142", agent: "Builder" } as const;

function ArtSurface({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      className={cn(
        "absolute overflow-hidden rounded-lg bg-surface-raised text-popover-foreground shadow-floating ring-1 ring-black/5 dark:ring-white/10",
        className,
      )}
    >
      {children}
    </div>
  );
}

function EngineeringArt() {
  const zh = useLocale() === "zh-Hans";
  const { t: tEngineering } = useT("engineering");
  const { t: tProjects } = useT("projects");
  const { t: tFork } = useT("fork-ui");
  const tabs = [
    tProjects(($) => $.detail.tab_overview),
    tFork(($) => $.projects.detail.tab_star_map),
    `${tProjects(($) => $.detail.tab_issues)} 18`,
    `${tEngineering(($) => $.views.wiki)} 12`,
  ];
  return (
    <ArtSurface className="top-2.5 left-6 w-[19.75rem]">
      <div className="flex gap-0.5 border-b border-surface-border px-1.5 pt-1">
        {tabs.map((tab, i) => (
          <span
            key={tab}
            className={cn(
              "border-b-2 px-1 pb-1 text-caption whitespace-nowrap",
              i === 0 ? "border-foreground font-medium" : "border-transparent text-muted-foreground",
            )}
          >
            {tab}
          </span>
        ))}
      </div>
      <div className="flex h-7 items-center gap-1.5 border-b border-surface-border pr-1.5 pl-2.5">
        <span className="text-caption font-medium">{ART_SAMPLE.milestone}</span>
        <span className="truncate text-caption text-muted-foreground">{zh ? "核心链路" : "Core flow"}</span>
        <span className="h-1.5 w-9 shrink-0 overflow-hidden rounded-full bg-muted">
          <span className="block h-full w-4/5 bg-foreground" />
        </span>
        <span className="text-micro text-muted-foreground tabular-nums">4/5</span>
        <span className="inline-flex h-5 shrink-0 items-center rounded-md bg-brand/10 px-1 text-micro font-medium whitespace-nowrap text-brand">
          {zh ? "主攻中" : "Current"}
        </span>
        <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-caption font-medium whitespace-nowrap">
          {zh ? "推进方针" : "Strategy"}
          <ChevronDown className="size-3 text-muted-foreground" />
        </span>
      </div>
      <div className="px-2.5 pt-1.5 pb-2">
        <div className="flex h-4 items-center justify-between">
          <span className="text-caption font-semibold">{tEngineering(($) => $.decisions.title)}</span>
          <span className="text-micro text-muted-foreground tabular-nums">1</span>
        </div>
        <div className="relative mt-1 rounded-md px-2.5 pt-1 pb-1.5 ring-1 ring-inset ring-input">
          <span className="absolute inset-y-0 left-0 w-0.5 bg-foreground" />
          <div className="flex items-center gap-1.5 text-caption whitespace-nowrap">
            <span className="font-mono text-muted-foreground">{ART_SAMPLE.issue}</span>
            <span className="truncate font-medium">{zh ? "决策：存储方案选型" : "Decision: Storage"}</span>
          </div>
          <div className="mt-1 grid w-[10.5rem] gap-1">
            {[
              { label: zh ? "增量快照（推荐）" : "Incremental (Recommended)", selected: true },
              { label: zh ? "全量归档" : "Full archive", selected: false },
            ].map((option) => (
              <div
                key={option.label}
                className={cn(
                  "flex h-5 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-caption ring-1 ring-inset",
                  option.selected ? "bg-brand/10 font-medium ring-brand" : "text-muted-foreground ring-input",
                )}
              >
                <span
                  className={cn(
                    "grid size-3 shrink-0 place-items-center rounded-full ring-1 ring-inset",
                    option.selected ? "ring-brand" : "ring-muted-foreground",
                  )}
                >
                  {option.selected && <span className="size-1.5 rounded-full bg-brand" />}
                </span>
                <span className="truncate">{option.label}</span>
              </div>
            ))}
          </div>
          <span className="absolute right-2 bottom-1.5 inline-flex h-[1.375rem] items-center rounded-md bg-primary px-2 text-caption font-medium whitespace-nowrap text-primary-foreground">
            {zh ? "提交拍板" : "Submit"}
          </span>
        </div>
      </div>
    </ArtSurface>
  );
}

const WIKI_NODES = [
  { cx: 40, cy: 24, r: 5 },
  { cx: 28, cy: 62, r: 4 },
  { cx: 52, cy: 90, r: 3.5 },
  { cx: 150, cy: 22, r: 5 },
  { cx: 162, cy: 64, r: 6 },
  { cx: 186, cy: 40, r: 3.5 },
  { cx: 104, cy: 88, r: 4 },
];

function BaselineWikiArt() {
  const zh = useLocale() === "zh-Hans";
  const { t } = useT("engineering");
  const pages = zh ? ["架构", "数据模型", "需求规格"] : ["Architecture", "Data model", "Requirements"];
  return (
    <>
      <ArtSurface className="top-4 left-6 flex w-[21rem]">
        <div className="w-[6.5rem] shrink-0 border-r border-surface-border px-1 pt-1 pb-10">
          <div className="flex h-7 items-center px-1.5 text-label font-medium">{t(($) => $.views.wiki)}</div>
          <div className="flex h-[1.625rem] items-center gap-1 px-1.5 text-label text-muted-foreground">
            <ChevronDown className="size-3" />
            <Folder className="size-3.5" />
            <span className="truncate">{pages[0]}</span>
          </div>
          <div className="flex h-[1.625rem] items-center gap-1 rounded-md bg-accent pr-1.5 pl-[1.375rem] text-label">
            <FileText className="size-3.5 shrink-0" />
            <span className="truncate">{pages[1]}</span>
          </div>
          <div className="flex h-[1.625rem] items-center gap-1 px-1.5 text-label text-muted-foreground">
            <FileText className="size-3.5 shrink-0" />
            <span className="truncate">{pages[2]}</span>
          </div>
        </div>
        <div className="min-w-0 flex-1 px-2.5 pt-2">
          <div className="flex items-center gap-1.5">
            <span className="inline-flex rounded-lg bg-muted p-0.5">
              <span className="px-1.5 text-caption text-muted-foreground">{t(($) => $.wiki.graph.readerView)}</span>
              <span className="rounded-md bg-surface-raised px-1.5 text-caption font-medium shadow-surface ring-1 ring-input">
                {t(($) => $.wiki.graph.graphView)}
              </span>
            </span>
            <span className="ml-auto inline-flex h-5 items-center rounded-md bg-muted px-1.5 text-micro font-medium text-muted-foreground">
              ZIP
            </span>
          </div>
          <svg viewBox="0 0 200 100" className="mt-0.5 block h-[6.25rem] w-full">
            <g fill="none" stroke="currentColor" strokeWidth="1.2" className="text-muted-foreground/40">
              <path d="M100 42 40 24M100 42 28 62M100 42 150 22M100 42 162 64M100 42 104 88M28 62 52 90M162 64 186 40M150 22 186 40" />
            </g>
            {WIKI_NODES.map((node) => (
              <circle key={`${node.cx}-${node.cy}`} {...node} className="fill-muted-foreground/55" />
            ))}
            <circle cx="100" cy="42" r="12" className="fill-brand/20" />
            <circle cx="100" cy="42" r="7.5" className="fill-brand" />
          </svg>
        </div>
      </ArtSurface>
      <div className="absolute top-28 left-49 z-10 w-39 rounded-lg bg-popover p-1.5 text-popover-foreground shadow-menu ring-1 ring-black/5 dark:ring-white/10">
        <div className="flex h-5 items-center">
          {[22, 34, 18].map((width, i) => (
            <span key={width} className={cn("flex h-5 items-center px-0.5", i > 0 && "bg-brand/20")}>
              <span
                className={cn("block h-1.5 rounded-full bg-muted-foreground/30", i > 0 && "bg-foreground/55")}
                style={{ width }}
              />
            </span>
          ))}
        </div>
        <div className="mt-0.5 flex h-[1.625rem] items-center gap-2 rounded-md bg-accent px-2 text-caption font-medium">
          <Bot className="size-3.5 text-muted-foreground" />
          {`@ ${ART_SAMPLE.agent}`}
        </div>
      </div>
    </>
  );
}

function ModelingArt() {
  const zh = useLocale() === "zh-Hans";
  const { t } = useT("fork-ui");
  const steps = zh ? ["三维建模", "材质灯光", "导出 .glb"] : ["Model", "Materials", "Export .glb"];
  return (
    <ArtSurface className="top-4 left-6 w-[21rem]">
      <div className="flex">
        <div className="w-[6.5rem] shrink-0 border-r border-surface-border px-2 pt-2">
          <div className="mb-1 flex items-center gap-1.5">
            <span className="grid size-[1.125rem] place-items-center rounded-full bg-brand/10 text-brand">
              <Bot className="size-3" />
            </span>
            <span className="text-caption font-medium">{ART_SAMPLE.agent}</span>
          </div>
          {steps.map((step) => (
            <div key={step} className="flex h-[1.375rem] items-center gap-1.5 text-caption">
              <CircleCheck className="size-3 shrink-0 text-success" />
              <span className="truncate">{step}</span>
            </div>
          ))}
        </div>
        <div className="dark relative h-28 flex-1 bg-page-canvas text-foreground">
          <svg
            viewBox="0 0 232 112"
            className="absolute inset-0 size-full"
            aria-label={t(($) => $.editor.attachment.glb_canvas_label)}
          >
            <g fill="none" stroke="currentColor" strokeWidth="1" className="text-muted-foreground/25">
              <path d="M26 82 116 44 206 82 116 120Z M71 63 161 101M98 52 188 90M71 101 161 63M44 92 134 54" />
            </g>
            <g stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" className="text-foreground/65">
              <path d="M116 14 146 29 116 44 86 29Z" className="fill-foreground/20" />
              <path d="M86 29 116 44 116 80 86 65Z" className="fill-foreground/5" />
              <path d="M146 29 116 44 116 80 146 65Z" className="fill-foreground/10" />
              <path d="M101 21.5 131 36.5M131 21.5 101 36.5M116 44V80" fill="none" strokeOpacity=".34" />
            </g>
            <circle cx="127" cy="27" r="8" fill="none" strokeWidth="1.5" className="stroke-brand" />
            <circle cx="127" cy="27" r="2.6" className="fill-brand" />
          </svg>
          <div className="absolute right-2 bottom-2 left-2 flex h-6 items-center gap-1.5 rounded-md bg-popover/90 pr-1 pl-2 ring-1 ring-white/10">
            <span className="font-mono text-micro font-medium whitespace-nowrap">(0.4,1.1,-0.3)</span>
            <span className="ml-auto inline-flex h-[1.125rem] items-center gap-1 rounded-xs bg-brand px-1.5 text-micro font-medium whitespace-nowrap text-white">
              <Copy className="size-3" />
              {t(($) => $.editor.attachment.glb_copy_coordinates)}
            </span>
          </div>
        </div>
      </div>
      <div className="flex h-7 items-center gap-1.5 border-t border-dashed border-brand/55 bg-brand/5 px-2.5">
        <Plug className="size-3.5 shrink-0 text-brand" />
        <span className="truncate text-caption font-medium">
          {zh ? "本地建模环境 · 可申请接入" : "Local modeling env · Request access"}
        </span>
      </div>
    </ArtSurface>
  );
}

export const LABRASTRO_ENGINEERING_HERO: WhatsNewHero = { ground: "lime", Art: EngineeringArt };
export const LABRASTRO_BASELINE_WIKI_HERO: WhatsNewHero = { ground: "brand", Art: BaselineWikiArt };
export const LABRASTRO_3D_MODELING_HERO: WhatsNewHero = { ground: "orange", Art: ModelingArt };
