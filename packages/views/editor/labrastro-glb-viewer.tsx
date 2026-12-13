"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { copyText } from "@multica/ui/lib/clipboard";
import {
  Box,
  Check,
  ChevronUp,
  Copy,
  LocateFixed,
  Pause,
  Play,
  RotateCcw,
  X,
} from "@multica/ui/icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@multica/ui/components/ui/dropdown-menu";
import { formatBytes } from "../common/format-bytes";
import { useT } from "../i18n";
import { fetchGlbArrayBuffer, isGlbAbortError, type GlbMetadataSource } from "./labrastro-glb-data";
import {
  formatGlbCoordinate,
  formatGlbCoordinates,
  LabrastroGlbEngine,
  type GlbModelInfo,
  type GlbPoint,
} from "./labrastro-glb-engine";
import styles from "./labrastro-glb-preview.module.css";

export interface LabrastroGlbViewerProps {
  filename: string;
  mediaUrl: string;
  attachmentId: string | null;
  workspaceId: string | null;
  metadataSource: GlbMetadataSource;
  loading: ReactNode;
  renderFallback: (message: string) => ReactNode;
}

interface ViewerModelInfo extends GlbModelInfo {
  sizeBytes: number;
}

type ViewerStatus = "loading" | "ready" | "load-error" | "webgl-error";

export default function LabrastroGlbViewer({
  filename,
  mediaUrl,
  attachmentId,
  workspaceId,
  metadataSource,
  loading,
  renderFallback,
}: LabrastroGlbViewerProps) {
  const { t } = useT("editor");
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const markerRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<LabrastroGlbEngine | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const copyVersionRef = useRef(0);
  const pickRef = useRef<GlbPoint | null>(null);
  const [status, setStatus] = useState<ViewerStatus>("loading");
  const [modelInfo, setModelInfo] = useState<ViewerModelInfo | null>(null);
  const [wireframe, setWireframe] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [activeClip, setActiveClip] = useState(0);
  const [progress, setProgress] = useState({ time: 0, duration: 0 });
  const [pick, setPick] = useState<GlbPoint | null>(null);
  const [copied, setCopied] = useState(false);
  const [copiedText, setCopiedText] = useState("");
  const [interacted, setInteracted] = useState(false);
  pickRef.current = pick;

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    const marker = markerRef.current;
    if (!container || !canvas || !marker) return;

    let active = true;
    let engine: LabrastroGlbEngine | null = null;
    const abort = new AbortController();
    setStatus("loading");
    setModelInfo(null);
    setWireframe(false);
    setPlaying(false);
    setActiveClip(0);
    setProgress({ time: 0, duration: 0 });
    setPick(null);
    setCopied(false);
    setCopiedText("");
    setInteracted(false);
    copyVersionRef.current += 1;

    try {
      engine = new LabrastroGlbEngine({
        canvas,
        container,
        marker,
        onPick: (point) => {
          copyVersionRef.current += 1;
          clearTimeout(copyTimerRef.current);
          setPick(point);
          setCopied(false);
          setCopiedText("");
        },
        onProgress: (time, duration) => setProgress({ time, duration }),
        onInteract: () => setInteracted(true),
      });
      engineRef.current = engine;
      canvas.focus({ preventScroll: true });
    } catch {
      setStatus("webgl-error");
      return () => abort.abort();
    }

    const currentEngine = engine;
    void fetchGlbArrayBuffer(
      { attachmentId, workspaceId, mediaUrl, metadataSource },
      abort.signal,
    )
      .then(async (buffer) => {
        if (!active || abort.signal.aborted) {
          throw new DOMException("The GLB preview was cancelled.", "AbortError");
        }
        return {
          info: await currentEngine.load(buffer),
          sizeBytes: buffer.byteLength,
        };
      })
      .then(({ info, sizeBytes }) => {
        if (!active) return;
        setModelInfo({ ...info, sizeBytes });
        setPlaying(info.clips.length > 0);
        setStatus("ready");
      })
      .catch((error: unknown) => {
        if (!active || isGlbAbortError(error)) return;
        currentEngine.dispose();
        engineRef.current = null;
        setStatus("load-error");
      });

    return () => {
      active = false;
      abort.abort();
      currentEngine.dispose();
      if (engineRef.current === currentEngine) engineRef.current = null;
    };
  }, [attachmentId, mediaUrl, metadataSource, workspaceId]);

  useEffect(() => () => {
    copyVersionRef.current += 1;
    clearTimeout(copyTimerRef.current);
  }, []);

  const clearSelection = () => engineRef.current?.clearPick();

  const toggleWireframe = () => {
    const enabled = !wireframe;
    engineRef.current?.setWireframe(enabled);
    setWireframe(enabled);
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
    const text = formatGlbCoordinates(pick);
    const version = copyVersionRef.current;
    if (await copyText(text)) {
      if (copyVersionRef.current !== version || pickRef.current !== pick) return;
      setCopiedText(text);
      setCopied(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        setCopiedText("");
      }, 2200);
    } else {
      toast.error(t(($) => $.attachment.copy_failed));
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest("[role='menu']")) return;

    if (event.key === "Escape" && pick) {
      event.preventDefault();
      event.stopPropagation();
      clearSelection();
      return;
    }

    if (
      target.closest("button, input, select, textarea, [contenteditable='true']") ||
      event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.repeat
    ) return;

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

  const progressFraction = progress.duration > 0
    ? Math.min(progress.time / progress.duration, 1)
    : 0;
  const failureMessage = status === "webgl-error"
    ? t(($) => $.attachment.glb_webgl_unavailable)
    : t(($) => $.attachment.glb_preview_failed);

  return (
    <div
      ref={containerRef}
      className={`dark ${styles.stage}`}
      data-glb-status={status}
      onKeyDown={handleKeyDown}
      onClick={(event) => event.stopPropagation()}
    >
      <canvas
        ref={canvasRef}
        className={styles.canvas}
        data-visible={status === "ready"}
        tabIndex={0}
        aria-label={`${t(($) => $.attachment.glb_canvas_label)}: ${filename}`}
      />
      <div ref={markerRef} className={styles.marker} hidden>
        <span className={styles.markerPulse} />
        <span className={styles.markerRing} />
        <span className={`${styles.markerTick} ${styles.markerHorizontal}`} />
        <span className={`${styles.markerTick} ${styles.markerVertical}`} />
        <span className={styles.markerCore} />
      </div>

      {status === "ready" && modelInfo && (
        <div className={styles.hud}>
          <div className={styles.hudTop}>
            <div className={`${styles.glass} ${styles.stats}`}>
              <span><strong>{modelInfo.triangles.toLocaleString()}</strong> {t(($) => $.attachment.glb_triangles)}</span>
              <i aria-hidden />
              <span>
                {modelInfo.clips.length > 0
                  ? <><strong>{modelInfo.clips.length}</strong> {t(($) => $.attachment.glb_clips)}</>
                  : t(($) => $.attachment.glb_static)}
              </span>
              <i className={styles.optional} aria-hidden />
              <span className={styles.optional}><strong>{formatBytes(modelInfo.sizeBytes)}</strong></span>
            </div>
            <div className={`${styles.glass} ${styles.tools}`}>
              <button
                type="button"
                className={styles.toolButton}
                aria-label={t(($) => $.attachment.glb_reset_view)}
                aria-keyshortcuts="R"
                title={t(($) => $.attachment.glb_reset_view_title)}
                onClick={() => engineRef.current?.resetView()}
              >
                <RotateCcw className="size-4" />
              </button>
              <button
                type="button"
                className={styles.toolButton}
                aria-label={t(($) => $.attachment.glb_wireframe)}
                aria-keyshortcuts="W"
                aria-pressed={wireframe}
                title={t(($) => $.attachment.glb_wireframe_title)}
                onClick={toggleWireframe}
              >
                <Box className="size-4" />
              </button>
            </div>
          </div>

          <div className={styles.hudBottom}>
            <div className={styles.hint} data-interacted={interacted}>
              <span className={styles.mouseHint}>{t(($) => $.attachment.glb_hint_rotate)}</span>
              <span className={styles.mouseHint}>{t(($) => $.attachment.glb_hint_zoom)}</span>
              <span className={styles.mouseHint}>{t(($) => $.attachment.glb_hint_pan)}</span>
              <span className={styles.mouseHint}>{t(($) => $.attachment.glb_hint_pick)}</span>
              <span className={styles.touchHint}>{t(($) => $.attachment.glb_hint_touch)}</span>
            </div>

            {pick && (
              <div className={styles.pickWrap}>
                {copiedText && <div className={styles.copiedText} role="status">{copiedText}</div>}
                <div className={`${styles.glass} ${styles.pick}`}>
                  <LocateFixed className={`size-4 ${styles.pickIcon}`} />
                  <div className={styles.coordinates}>
                    {pick.map((value, index) => (
                      <span key={index}>
                        <small>{"XYZ"[index]}</small>{formatGlbCoordinate(value)}
                      </span>
                    ))}
                  </div>
                  <button
                    type="button"
                    className={styles.copyButton}
                    data-copied={copied}
                    onClick={copyCoordinates}
                  >
                    {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                    {copied
                      ? t(($) => $.attachment.glb_copied)
                      : t(($) => $.attachment.glb_copy_coordinates)}
                  </button>
                  <button
                    type="button"
                    className={styles.clearPick}
                    aria-label={t(($) => $.attachment.glb_clear_pick)}
                    title={t(($) => $.attachment.glb_clear_pick)}
                    onClick={clearSelection}
                  >
                    <X className="size-4" />
                  </button>
                </div>
              </div>
            )}

            {modelInfo.clips.length > 0 && (
              <div className={`${styles.glass} ${styles.animationBar}`} data-playing={playing}>
                <button
                  type="button"
                  className={styles.playButton}
                  aria-label={playing
                    ? t(($) => $.attachment.glb_pause)
                    : t(($) => $.attachment.glb_play)}
                  aria-keyshortcuts="Space"
                  title={playing
                    ? t(($) => $.attachment.glb_pause)
                    : t(($) => $.attachment.glb_play)}
                  onClick={togglePlaying}
                >
                  {playing ? <Pause className="size-4" /> : <Play className="size-4" />}
                </button>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        className={styles.clipTrigger}
                        aria-label={t(($) => $.attachment.glb_animation_clip)}
                      >
                        <span>{modelInfo.clips[activeClip]?.name}</span>
                        <ChevronUp className="size-4" />
                      </button>
                    }
                  />
                  <DropdownMenuContent
                    className="dark min-w-48 border-input bg-popover text-popover-foreground"
                    side="top"
                    align="start"
                    sideOffset={6}
                  >
                    <DropdownMenuRadioGroup
                      value={String(activeClip)}
                      onValueChange={(value) => selectClip(Number(value))}
                    >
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
                <div className={styles.animationStatus}>
                  <span className={styles.statusDot} aria-hidden />
                  <span>
                    {playing
                      ? t(($) => $.attachment.glb_playing)
                      : t(($) => $.attachment.glb_paused)}
                  </span>
                  <span className={styles.optional}>
                    {/* eslint-disable-next-line i18next/no-literal-string -- SI seconds unit, not localized prose. */}
                    {progress.time.toFixed(1)} / {progress.duration.toFixed(1)}s
                  </span>
                </div>
                <div
                  className={styles.animationProgress}
                  role="progressbar"
                  aria-label={modelInfo.clips[activeClip]?.name}
                  aria-valuemin={0}
                  aria-valuemax={progress.duration}
                  aria-valuenow={progress.time}
                >
                  <i style={{ transform: `scaleX(${progressFraction})` }} />
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {status === "loading" && <div className={styles.state}>{loading}</div>}
      {(status === "load-error" || status === "webgl-error") && (
        <div className={styles.state}>{renderFallback(failureMessage)}</div>
      )}
    </div>
  );
}
