"use client";

import { useEffect, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { ApiError } from "@multica/core/api/client";
import { useConfigStore } from "@multica/core/config";
import { attachmentIdFromDownloadURL, attachmentIdFromLocalUploadURL, attachmentIdFromStorageURL } from "@multica/core/types/attachment-url";
import { resolvePublicFileUrl } from "@multica/core/workspace/avatar-url";
import { createShortcutChord } from "@multica/core/shortcuts";
import { toast } from "sonner";
import { CopyCheckIcon } from "@multica/ui/components/common/copy-check-icon";
import { TooltipHint } from "@multica/ui/components/common/tooltip-hint";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from "@multica/ui/components/ui/dropdown-menu";
import { Box, ChevronUp, LocateFixed, Pause, Play, RotateCcw, X } from "@multica/ui/icons";
import { copyText } from "@multica/ui/lib/clipboard";
import { cn } from "@multica/ui/lib/utils";
import { ShortcutKeycaps } from "../common/shortcut-keycaps";
import { useLocale, useT } from "../i18n";
import {
  INLINE_BLOB_GC_MS, recoverFailedPreview, retryAttachmentPreview, useResignedInlineMedia,
} from "./hooks/use-inline-media-url";
import {
  formatGlbCoordinate, formatGlbCoordinates, LabrastroGlbEngine, type GlbModelInfo, type GlbPoint,
} from "./labrastro-glb-engine";

export interface LabrastroGlbViewerProps {
  filename: string;
  mediaUrl: string;
  attachmentId: string | null;
  workspaceId: string | null;
  metadataSource: "workspace" | "markdown-link";
  loading: ReactNode;
  renderFallback: (message: string) => ReactNode;
}
type EngineStatus = "loading" | "ready" | "parse-error" | "webgl-error";
type ControlProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  shortcut?: string;
  side?: "top" | "bottom";
};

const GLASS_CLASS = "pointer-events-auto border border-border bg-background/60 shadow-surface backdrop-blur-md backdrop-saturate-120";
const CONTROL_CLASS = "flex shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-[background-color,color,scale] duration-150 ease-ui-out hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-brand active:scale-96 motion-reduce:transition-none motion-reduce:active:scale-100";

function Control({ label, shortcut, side, className, ...props }: ControlProps) {
  return (
    <TooltipHint
      label={label}
      shortcut={shortcut ? <ShortcutKeycaps shortcut={createShortcutChord(shortcut)} decorative className="ml-1.5" /> : undefined}
      side={side}
    >
      <button type="button" className={cn(CONTROL_CLASS, className)} {...props} />
    </TooltipHint>
  );
}

function useGlbArrayBuffer({
  attachmentId, mediaUrl, workspaceId, metadataSource,
}: LabrastroGlbViewerProps) {
  const cdnDomain = useConfigStore((s) => s.cdnDomain);
  const pickedUrl = resolvePublicFileUrl(mediaUrl) ?? mediaUrl;
  const id = attachmentId ??
    attachmentIdFromDownloadURL(pickedUrl) ??
    attachmentIdFromLocalUploadURL(pickedUrl) ??
    attachmentIdFromStorageURL(pickedUrl, cdnDomain) ??
    null;
  const authorized = useResignedInlineMedia(id ?? undefined, pickedUrl, false, {
    enabled: !!id,
    refreshOnMount: true,
    metadataSource,
    workspaceId: workspaceId ?? undefined,
  });
  const bytesQuery = useQuery({
    queryKey: ["attachment-glb-buffer", id ?? authorized.url],
    queryFn: async ({ signal }) => {
      if (!authorized.url && id) {
        return (await api.getAttachmentBlob(id, signal)).arrayBuffer();
      }
      const response = await fetch(authorized.url, { signal });
      if (!response.ok) {
        throw new ApiError(
          `GLB download failed (${response.status})`,
          response.status,
          response.statusText,
        );
      }
      return response.arrayBuffer();
    },
    enabled: !authorized.pending && !authorized.failed && (!!authorized.url || !!id),
    staleTime: Infinity,
    gcTime: INLINE_BLOB_GC_MS,
    retry: retryAttachmentPreview,
    retryDelay: (attempt) => 1000 * 2 ** attempt,
    refetchOnWindowFocus: recoverFailedPreview,
    refetchOnReconnect: recoverFailedPreview,
  });

  const failed = authorized.failed || (!authorized.pending && bytesQuery.isError);
  return { buffer: authorized.pending || failed ? undefined : bytesQuery.data, failed };
}

export default function LabrastroGlbViewer(props: LabrastroGlbViewerProps) {
  const { filename, loading, renderFallback } = props;
  const { t } = useT("editor");
  const locale = useLocale();
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const markerRef = useRef<HTMLDivElement>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<LabrastroGlbEngine | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const pickRef = useRef<GlbPoint | null>(null);
  const [engineStatus, setEngineStatus] = useState<EngineStatus>("loading");
  const [modelInfo, setModelInfo] = useState<GlbModelInfo | null>(null);
  const [wireframe, setWireframe] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [activeClip, setActiveClip] = useState(0);
  const [pick, setPick] = useState<GlbPoint | null>(null);
  const [copied, setCopied] = useState(false);
  const [interacted, setInteracted] = useState(false);
  const { buffer, failed } = useGlbArrayBuffer(props);
  const status = failed ? "load-error" : engineStatus;
  pickRef.current = pick;

  useEffect(() => {
    if (!buffer) return;
    const container = containerRef.current;
    const canvas = canvasRef.current;
    const marker = markerRef.current;
    if (!container || !canvas || !marker) return;
    let active = true;
    let engine: LabrastroGlbEngine;
    try {
      engine = new LabrastroGlbEngine({
        canvas, container, marker,
        onPick: (point) => {
          clearTimeout(copyTimerRef.current);
          setPick(point);
          setCopied(false);
        },
        onProgress: (fraction) => {
          const progress = progressRef.current;
          if (!progress) return;
          progress.style.transform = `scaleX(${fraction})`;
          const value = String(Number(fraction.toFixed(2)));
          const progressbar = progress.parentElement;
          if (progressbar && progressbar.getAttribute("aria-valuenow") !== value) {
            progressbar.setAttribute("aria-valuenow", value);
          }
        },
        onInteract: () => setInteracted(true),
      });
      engineRef.current = engine;
      canvas.dataset.autofocused = "";
      canvas.focus({ preventScroll: true });
    } catch {
      setEngineStatus("webgl-error");
      return;
    }
    void engine.load(buffer).then((info) => {
      if (!active) return;
      setModelInfo(info);
      setPlaying(info.clips.length > 0);
      setEngineStatus("ready");
    }).catch(() => {
      if (!active) return;
      engine.dispose();
      engineRef.current = null;
      setEngineStatus("parse-error");
    });
    return () => {
      active = false;
      engine.dispose();
      if (engineRef.current === engine) engineRef.current = null;
    };
  }, [buffer]);
  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  const clearSelection = () => engineRef.current?.clearPick();
  const toggleWireframe = () => {
    engineRef.current?.setWireframe(!wireframe);
    setWireframe(!wireframe);
  };
  const togglePlaying = () => {
    engineRef.current?.setPlaying(!playing);
    setPlaying(!playing);
  };
  const selectClip = (index: number) => {
    engineRef.current?.selectClip(index);
    setActiveClip(index);
    setPlaying(true);
  };
  const copyCoordinates = async () => {
    if (!pick) return;
    if (await copyText(formatGlbCoordinates(pick))) {
      if (pickRef.current !== pick) return;
      setCopied(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 2200);
    } else toast.error(t(($) => $.attachment.copy_failed));
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (status !== "ready") return;
    const target = event.target as HTMLElement;
    if (target.closest("[role='menu']")) return;
    if (event.key === "Escape" && pick) {
      event.preventDefault();
      event.stopPropagation();
      clearSelection();
      return;
    }
    if (target.closest("button, input, select, textarea, [contenteditable='true']") ||
      event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.repeat) return;
    const key = event.key.toLowerCase();
    if (key === "r") {
      event.preventDefault();
      engineRef.current?.resetView();
    } else if (key === "w") {
      event.preventDefault();
      toggleWireframe();
    } else if (event.key === " " && modelInfo?.clips.length) {
      event.preventDefault();
      togglePlaying();
    }
  };
  const failureMessage = status === "webgl-error"
    ? t(($) => $.attachment.glb_webgl_unavailable)
    : t(($) => $.attachment.glb_preview_failed);

  return (
    <div
      ref={containerRef}
      className="dark @container/stage relative h-full min-h-0 touch-none overflow-hidden bg-[radial-gradient(ellipse_75%_70%_at_50%_46%,var(--muted)_0%,var(--secondary)_52%,var(--background)_100%)] text-foreground select-none"
      data-glb-status={status} onKeyDown={handleKeyDown} onClick={(event) => event.stopPropagation()}
    >
      <canvas
        ref={canvasRef}
        className="absolute inset-0 block size-full cursor-grab opacity-0 outline-none transition-opacity duration-200 ease-ui-out -outline-offset-2 active:cursor-grabbing data-[visible=true]:opacity-100 not-data-[autofocused]:focus-visible:outline-2 not-data-[autofocused]:focus-visible:outline-solid not-data-[autofocused]:focus-visible:outline-brand motion-reduce:transition-none"
        data-visible={status === "ready"} tabIndex={0}
        aria-label={`${t(($) => $.attachment.glb_canvas_label)}: ${filename}`}
        onBlur={(event) => {
          delete event.currentTarget.dataset.autofocused;
        }}
      />
      <div ref={markerRef} className="pointer-events-none absolute top-0 left-0 z-2 size-0" hidden>
        <span className="absolute -top-2.75 -left-2.75 size-5.5 animate-ping rounded-full border-[1.5px] border-brand motion-reduce:animate-none" />
        <span className="absolute -top-2.75 -left-2.75 size-5.5 rounded-full border-[1.5px] border-foreground/95 shadow-surface" />
        <span className="absolute -top-px -left-4.25 h-px w-8.5 bg-foreground/90 [mask:linear-gradient(90deg,#000_0_6px,transparent_6px_28px,#000_28px)]" />
        <span className="absolute -top-4.25 -left-px h-8.5 w-px bg-foreground/90 [mask:linear-gradient(#000_0_6px,transparent_6px_28px,#000_28px)]" />
        <span className="absolute -top-0.75 -left-0.75 size-1.5 rounded-full bg-brand shadow-surface" />
      </div>

      {status === "ready" && modelInfo && (
        <div className="pointer-events-none absolute inset-0 flex flex-col justify-between p-3 @max-3xl/stage:p-2">
          <div className="flex min-w-0 items-start justify-between gap-2">
            <div className={cn(GLASS_CLASS, "inline-flex h-7 items-center gap-2 rounded-full px-3 text-caption whitespace-nowrap tabular-nums text-muted-foreground")}>
              <span><strong className="font-medium text-foreground">{modelInfo.triangles.toLocaleString(locale)}</strong> {t(($) => $.attachment.glb_triangles)}</span>
              <i className="size-0.5 rounded-full bg-faint-foreground" aria-hidden />
              <span>{modelInfo.clips.length > 0
                ? <><strong className="font-medium text-foreground">{modelInfo.clips.length}</strong> {t(($) => $.attachment.glb_clips)}</>
                : t(($) => $.attachment.glb_static)}</span>
            </div>
            <div className={cn(GLASS_CLASS, "inline-flex gap-0.5 rounded-lg p-0.5")}>
              <Control
                label={t(($) => $.attachment.glb_reset_view)} shortcut="R" side="bottom"
                className="size-8 @max-3xl/stage:size-11" aria-label={t(($) => $.attachment.glb_reset_view)}
                aria-keyshortcuts="R" onClick={() => engineRef.current?.resetView()}
              ><RotateCcw className="size-4" /></Control>
              <Control
                label={t(($) => $.attachment.glb_wireframe)} shortcut="W" side="bottom"
                className="relative size-8 after:absolute after:top-1.25 after:right-1.25 after:hidden after:size-1 after:rounded-full after:bg-brand aria-pressed:bg-secondary aria-pressed:text-brand aria-pressed:after:block @max-3xl/stage:size-11"
                aria-label={t(($) => $.attachment.glb_wireframe)} aria-keyshortcuts="W" aria-pressed={wireframe} onClick={toggleWireframe}
              ><Box className="size-4" /></Control>
            </div>
          </div>

          <div className="relative flex min-w-0 flex-col items-center justify-end gap-2 @max-3xl/stage:items-stretch">
            <div
              className="self-start px-0.5 py-1 text-caption text-muted-foreground transition-opacity duration-150 data-[interacted=true]:opacity-45 motion-reduce:transition-none @max-3xl/stage:self-center @max-3xl/stage:p-0 @max-3xl/stage:pb-0.5 @max-3xl/stage:text-center @max-3xl/stage:data-[interacted=true]:hidden [&>span+span]:before:mx-1.5 [&>span+span]:before:opacity-60 [&>span+span]:before:content-['·']"
              data-interacted={interacted}
            >
              <span className="@max-3xl/stage:hidden">{t(($) => $.attachment.glb_hint_rotate)}</span>
              <span className="@max-3xl/stage:hidden">{t(($) => $.attachment.glb_hint_zoom)}</span>
              <span className="@max-3xl/stage:hidden">{t(($) => $.attachment.glb_hint_pan)}</span>
              <span className="@max-3xl/stage:hidden">{t(($) => $.attachment.glb_hint_pick)}</span>
              <span className="hidden @max-3xl/stage:inline">{t(($) => $.attachment.glb_hint_touch)}</span>
            </div>

            {pick && (
              <div className={cn(GLASS_CLASS, "flex max-w-full animate-in fade-in-0 slide-in-from-bottom-1.5 items-center gap-0.5 rounded-lg p-0.75 duration-200 ease-ui-out motion-reduce:animate-none @max-3xl/stage:w-full @max-3xl/stage:flex-wrap @max-3xl/stage:gap-1.5 @max-3xl/stage:p-1.5")}>
                <LocateFixed className="h-4 w-7 shrink-0 text-brand @max-3xl/stage:hidden" />
                <div className="flex items-center gap-3.5 pr-2.5 pl-0.5 font-mono text-label font-medium whitespace-nowrap tabular-nums @max-3xl/stage:flex-[1_0_100%] @max-3xl/stage:justify-between @max-3xl/stage:gap-1.5 @max-3xl/stage:px-1.5 @max-3xl/stage:pt-0.5 @max-3xl/stage:pb-0">
                  {pick.map((value, index) => (
                    <span className="inline-flex gap-1.25" key={index}>
                      <span className="text-muted-foreground">{"XYZ"[index]}</span>{formatGlbCoordinate(value)}
                    </span>
                  ))}
                </div>
                <button
                  type="button"
                  className={cn(
                    "inline-flex h-7 items-center justify-center gap-1.5 rounded-md bg-secondary px-2.5 text-caption whitespace-nowrap outline-none transition-colors duration-150 hover:bg-muted focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-brand motion-reduce:transition-none @max-3xl/stage:h-11 @max-3xl/stage:flex-1",
                    copied ? "text-success" : "text-foreground",
                  )}
                  data-copied={copied} onClick={copyCoordinates}
                >
                  <CopyCheckIcon copied={copied} className="size-4" />
                  {copied ? t(($) => $.attachment.glb_copied) : t(($) => $.attachment.glb_copy_coordinates)}
                </button>
                <Control
                  label={t(($) => $.attachment.glb_clear_pick)} className="size-7 @max-3xl/stage:size-11"
                  aria-label={t(($) => $.attachment.glb_clear_pick)} onClick={clearSelection}
                ><X className="size-4" /></Control>
              </div>
            )}

            {modelInfo.clips.length > 0 && (
              <div className={cn(GLASS_CLASS, "relative flex h-10 w-fit max-w-full items-center gap-1 rounded-lg py-0.75 pr-3 pl-0.75 @max-3xl/stage:h-12.5 @max-3xl/stage:w-full @max-3xl/stage:justify-start @max-3xl/stage:pr-2.5")} data-playing={playing}>
                <Control
                  label={playing ? t(($) => $.attachment.glb_pause) : t(($) => $.attachment.glb_play)}
                  shortcut="Space" className="size-8.5 text-foreground @max-3xl/stage:size-11"
                  aria-label={playing ? t(($) => $.attachment.glb_pause) : t(($) => $.attachment.glb_play)}
                  aria-keyshortcuts="Space" onClick={togglePlaying}
                >{playing ? <Pause className="size-4" /> : <Play className="size-4" />}</Control>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        className="inline-flex h-8.5 min-w-28 max-w-55 items-center justify-between gap-1.5 rounded-md pr-2 pl-2.5 text-label font-medium outline-none transition-colors duration-150 hover:bg-secondary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-brand data-[state=open]:bg-secondary motion-reduce:transition-none @max-3xl/stage:h-11 @max-3xl/stage:max-w-none @max-3xl/stage:flex-1"
                        aria-label={t(($) => $.attachment.glb_animation_clip)}
                      >
                        <span className="truncate">{modelInfo.clips[activeClip]?.name}</span>
                        <ChevronUp className="size-4 shrink-0 text-muted-foreground" />
                      </button>
                    }
                  />
                  <DropdownMenuContent className="dark min-w-48 border-input bg-popover text-popover-foreground" side="top" align="start" sideOffset={6}>
                    <DropdownMenuRadioGroup value={String(activeClip)} onValueChange={(value) => selectClip(Number(value))}>
                      {modelInfo.clips.map((clip, index) => (
                        <DropdownMenuRadioItem key={`${clip.name}-${index}`} value={String(index)}>
                          <span className="flex-1 truncate">{clip.name}</span>
                          <span className="ml-4 text-caption text-muted-foreground tabular-nums">
                            {/* eslint-disable-next-line i18next/no-literal-string -- SI seconds unit, not localized prose. */}
                            {clip.duration.toFixed(1)}s
                          </span>
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
                <div className="ml-1.5 inline-flex min-w-33 items-center gap-1.5 border-l border-input pl-3 text-caption whitespace-nowrap tabular-nums text-muted-foreground @max-3xl/stage:ml-0 @max-3xl/stage:min-w-0 @max-3xl/stage:pl-2">
                  <span className={cn("size-1.5 shrink-0 rounded-full", playing ? "bg-success" : "bg-faint-foreground")} aria-hidden />
                  <span>{playing ? t(($) => $.attachment.glb_playing) : t(($) => $.attachment.glb_paused)}</span>
                </div>
                <div
                  className="pointer-events-none absolute right-2 bottom-0 left-2 h-0.5 overflow-hidden rounded-xs bg-foreground/6"
                  role="progressbar" aria-label={modelInfo.clips[activeClip]?.name}
                  aria-valuemin={0} aria-valuemax={1} aria-valuenow={0}
                >
                  <div ref={progressRef} className="size-full origin-left bg-foreground/40" style={{ transform: "scaleX(0)" }} />
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {status === "loading" && <div className="absolute inset-0 [&>*]:min-h-0">{loading}</div>}
      {(status === "load-error" || status === "parse-error" || status === "webgl-error") && (
        <div className="absolute inset-0 [&>*]:min-h-0">{renderFallback(failureMessage)}</div>
      )}
    </div>
  );
}
