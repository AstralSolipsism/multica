"use client";

import type { ReactNode } from "react";
import type { SupportedLocale } from "@multica/core/i18n";
import { Bot, ChevronDown, CircleCheck, Copy, FileText, Folder, Plug } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useLocale, useT } from "../i18n";
import type { WhatsNewHero } from "./heroes";

const ART_SAMPLE = { milestone: "M2", issue: "OL-142", agent: "Builder", clause: "C4-1", pullRequest: "PR #42", checks: "CI · 4/4" } as const;

type ArtCopy = {
  coreFlow: string;
  decision: string;
  incremental: string;
  fullArchive: string;
  submit: string;
  pages: readonly [string, string, string];
  steps: readonly [string, string, string];
  access: string;
};

const ART_COPY: Record<SupportedLocale, ArtCopy> = {
  en: {
    coreFlow: "Core flow", decision: "Decision: Storage", incremental: "Incremental (Recommended)", fullArchive: "Full archive", submit: "Submit",
    pages: ["Architecture", "Data model", "Requirements"], steps: ["Model", "Materials", "Export .glb"], access: "Local modeling env · Request access",
  },
  "zh-Hans": {
    coreFlow: "核心链路", decision: "决策：存储方案选型", incremental: "增量快照（推荐）", fullArchive: "全量归档", submit: "提交拍板",
    pages: ["架构", "数据模型", "需求规格"], steps: ["三维建模", "材质灯光", "导出 .glb"], access: "本地建模环境 · 可申请接入",
  },
  "zh-Hant": {
    coreFlow: "核心鏈路", decision: "決策：儲存方案選型", incremental: "增量快照（建議）", fullArchive: "全量歸檔", submit: "提交拍板",
    pages: ["架構", "資料模型", "需求規格"], steps: ["3D 建模", "材質燈光", "匯出 .glb"], access: "本地建模環境 · 申請開通接入",
  },
  ja: {
    coreFlow: "コアフロー", decision: "決定：ストレージ方式", incremental: "増分スナップショット（推奨）", fullArchive: "全量アーカイブ", submit: "送信",
    pages: ["アーキテクチャ", "データモデル", "要件仕様"], steps: ["モデリング", "マテリアル", ".glb を書き出し"], access: "ローカルモデリング環境 · アクセスを申請",
  },
  ko: {
    coreFlow: "핵심 흐름", decision: "결정: 스토리지 방식", incremental: "증분 스냅샷(권장)", fullArchive: "전체 아카이브", submit: "제출",
    pages: ["아키텍처", "데이터 모델", "요구 사항"], steps: ["3D 모델링", "재질·조명", ".glb \uB0B4\uBCF4\uB0B4\uAE30"], access: "로컬 모델링 환경 · 접근 권한 신청",
  },
  fr: {
    coreFlow: "Flux principal", decision: "Décision : stockage", incremental: "Incrémental (recommandé)", fullArchive: "Archive complète", submit: "Envoyer",
    pages: ["Architecture", "Modèle de données", "Exigences"], steps: ["Modélisation", "Matériaux", "Exporter .glb"], access: "Environnement local · Demander l’accès",
  },
  es: {
    coreFlow: "Flujo principal", decision: "Decisión: almacenamiento", incremental: "Incremental (recomendado)", fullArchive: "Archivo completo", submit: "Enviar",
    pages: ["Arquitectura", "Modelo de datos", "Requisitos"], steps: ["Modelado", "Materiales", "Exportar .glb"], access: "Entorno local · Solicitar acceso",
  },
  ru: {
    coreFlow: "Основной поток", decision: "Решение: хранилище", incremental: "Инкрементально (рекомендуется)", fullArchive: "Полный архив", submit: "Отправить",
    pages: ["Архитектура", "Модель данных", "Требования"], steps: ["Моделирование", "Материалы", "Экспорт .glb"], access: "Локальная среда · Запросить доступ",
  },
  "pt-BR": {
    coreFlow: "Fluxo principal", decision: "Decisão: armazenamento", incremental: "Incremental (recomendado)", fullArchive: "Arquivo completo", submit: "Enviar",
    pages: ["Arquitetura", "Modelo de dados", "Requisitos"], steps: ["Modelagem", "Materiais", "Exportar .glb"], access: "Ambiente local · Solicitar acesso",
  },
};

function useArtCopy(): ArtCopy {
  return ART_COPY[useLocale() as SupportedLocale] ?? ART_COPY.en;
}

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

function GovernanceArt() {
  const copy = useArtCopy();
  const { t } = useT("engineering");
  return (
    <ArtSurface className="inset-x-6 top-6 text-xs">
      <div className="flex items-center gap-2 border-b px-3 py-2 font-medium">
        <FileText className="size-3.5 text-muted-foreground" />
        {t(($) => $.views.wiki)}
        <span className="ml-auto font-mono text-muted-foreground">{ART_SAMPLE.clause}</span>
      </div>
      <div className="flex items-center gap-2 px-3 py-3">
        <span className="truncate">{copy.pages[0]}</span>
        <div className="ml-auto flex items-center text-[10px] font-medium">
          {["Wiki", "LikeC4", "PR"].map((step) => (
            <span key={step} className="flex items-center before:h-px before:w-3 before:bg-current first:before:hidden">
              <span className="rounded border bg-muted px-1.5 py-1">{step}</span>
            </span>
          ))}
        </div>
      </div>
      <div className="flex items-center gap-2 border-t bg-muted/40 px-3 py-2 font-mono">
        {ART_SAMPLE.pullRequest}
        <CircleCheck className="ml-auto size-3.5 text-emerald-600 dark:text-emerald-400" />
        {ART_SAMPLE.checks}
      </div>
    </ArtSurface>
  );
}

export const LABRASTRO_GOVERNANCE_HERO: WhatsNewHero = { ground: "ice", Art: GovernanceArt };

function EngineeringArt() {
  const copy = useArtCopy();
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
              "min-w-0 truncate border-b-2 px-1 pb-1 text-caption",
              i === 0 ? "border-foreground font-medium" : "border-transparent text-muted-foreground",
            )}
          >
            {tab}
          </span>
        ))}
      </div>
      <div className="flex h-7 items-center gap-1.5 border-b border-surface-border pr-1.5 pl-2.5">
        <span className="text-caption font-medium">{ART_SAMPLE.milestone}</span>
        <span className="truncate text-caption text-muted-foreground">{copy.coreFlow}</span>
        <span className="h-1.5 w-9 shrink-0 overflow-hidden rounded-full bg-muted">
          <span className="block h-full w-4/5 bg-foreground" />
        </span>
        <span className="text-micro text-muted-foreground tabular-nums">4/5</span>
        <span className="inline-flex h-5 shrink-0 items-center rounded-md bg-brand/10 px-1 text-micro font-medium whitespace-nowrap text-brand">
          {tEngineering(($) => $.stage.status.current)}
        </span>
        <span className="ml-auto inline-flex h-5 max-w-[42%] shrink-0 items-center gap-0.5 pl-1 text-caption font-medium">
          <span className="truncate">{tEngineering(($) => $.stage.summaryLabel)}</span>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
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
            <span className="truncate font-medium">{copy.decision}</span>
          </div>
          <div className="mt-1 grid w-[10.5rem] gap-1">
            {[
              { label: copy.incremental, selected: true },
              { label: copy.fullArchive, selected: false },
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
            {copy.submit}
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
  const copy = useArtCopy();
  const { t } = useT("engineering");
  const pages = copy.pages;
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
            <g fill="none" strokeWidth="1.2" className="stroke-muted-foreground/40">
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
  const copy = useArtCopy();
  const { t } = useT("fork-ui");
  const steps = copy.steps;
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
          <svg viewBox="0 0 232 112" className="absolute inset-0 size-full">
            <g fill="none" strokeWidth="1" className="stroke-muted-foreground/25">
              <path d="M26 82 116 44 206 82 116 120Z M71 63 161 101M98 52 188 90M71 101 161 63M44 92 134 54" />
            </g>
            <g strokeWidth="1.1" strokeLinejoin="round" className="stroke-foreground/65">
              <path d="M116 14 146 29 116 44 86 29Z" className="fill-foreground/20" />
              <path d="M86 29 116 44 116 80 86 65Z" className="fill-foreground/5" />
              <path d="M146 29 116 44 116 80 146 65Z" className="fill-foreground/10" />
              <path d="M101 21.5 131 36.5M131 21.5 101 36.5M116 44V80" fill="none" strokeOpacity=".34" />
            </g>
            <circle cx="127" cy="27" r="8" fill="none" strokeWidth="1.5" className="stroke-brand" />
            <circle cx="127" cy="27" r="2.6" className="fill-brand" />
          </svg>
          <div className="absolute right-2 bottom-2 left-2 flex h-6 min-w-0 items-center gap-1 rounded-md bg-popover/90 pr-1 pl-1.5 ring-1 ring-white/10">
            <span className="shrink-0 font-mono text-micro font-medium whitespace-nowrap">(0,1,-1)</span>
            <span className="ml-auto inline-flex h-[1.125rem] min-w-0 items-center gap-1 rounded-xs bg-brand px-1 text-micro font-medium text-white">
              <Copy className="size-3 shrink-0" />
              <span className="truncate">{t(($) => $.editor.attachment.glb_copy_coordinates)}</span>
            </span>
          </div>
        </div>
      </div>
      <div className="flex h-7 items-center gap-1.5 border-t border-dashed border-brand/55 bg-brand/5 px-2.5">
        <Plug className="size-3.5 shrink-0 text-brand" />
        <span className="truncate text-caption font-medium">
          {copy.access}
        </span>
      </div>
    </ArtSurface>
  );
}

export const LABRASTRO_ENGINEERING_HERO: WhatsNewHero = { ground: "lime", Art: EngineeringArt };
export const LABRASTRO_BASELINE_WIKI_HERO: WhatsNewHero = { ground: "brand", Art: BaselineWikiArt };
export const LABRASTRO_3D_MODELING_HERO: WhatsNewHero = { ground: "orange", Art: ModelingArt };
