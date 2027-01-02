"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  api,
  inspirationKeys,
  inspirationMediaUrl,
  type InspirationCard,
  type InspirationCategory,
  type InspirationItemDetail,
} from "@multica/core/api";
import { isEditableShortcutTarget } from "@multica/core/shortcuts";
import { Dialog, DialogClose, DialogOverlay, DialogPopup, DialogPortal, SafeAreaLayer } from "@multica/ui/components/ui/dialog";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Button } from "@multica/ui/components/ui/button";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { Input } from "@multica/ui/components/ui/input";
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  Info,
  MessageSquareText,
  Mic,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  Search,
  X,
} from "@multica/ui/icons";
import { toast } from "sonner";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { externalHttpUrl } from "../platform/open-external";
import { InspirationCover, PlatformBadge, PostImage } from "./item-cover";
import { CommentPreviewContainer, FeaturedComments } from "./featured-comments";
import { inspirationErrorMessage, inspirationUnavailable } from "./errors";
import { formatInspirationDuration, sameItemAnchor } from "./format";
import {
  InspirationCategoryTag,
  InspirationCategoryTags,
  inspirationCategoryName,
  inspirationCategoryRootHue,
} from "./category-tags";
import { PurposeSection } from "./purpose-tags";
import { ItemEditButton, ItemEditor, ItemEditorCancels } from "./item-editor";
import { useItemUndoToastOptions } from "./use-inspiration-undo";
import type { InspirationPlayerContextValue, OpenItemOptions } from "./types";

interface InspirationSeekRequest {
  seconds: number;
}

interface Selection {
  list?: InspirationCard[];
  wiki?: boolean;
  item: InspirationCard;
  index: number;
  closing?: "stop" | "minimize";
}

interface InternalPlayerValue {
  selection: Selection | null;
  dismiss: (action: "stop" | "minimize") => void;
  finishClose: () => void;
  startPlayback: (item: InspirationCard, preview?: boolean) => void;
  workspaceId: string;
  mediaRef: RefObject<HTMLMediaElement | null>;
  playRequestRef: RefObject<number>;
  fullPlayback: boolean;
  seekRequest: InspirationSeekRequest | null;
  setIsPlaying: (playing: boolean) => void;
  playMedia: (media: HTMLMediaElement) => void;
  seek: (item: InspirationCard, seconds: number) => void;
  expandPlayback: () => void;
  consumeSeekRequest: () => void;
}

const PlayerContext = createContext<InspirationPlayerContextValue | null>(null);
const InternalPlayerContext = createContext<InternalPlayerValue | null>(null);

function withFullVideoSlice(item: InspirationCard): InspirationCard {
  if (item.content_type !== "video" || item.slice) return item;
  return {
    ...item,
    slice: { start_seconds: 0, end_seconds: item.duration_seconds, preferred_media: "video" },
  };
}

function mediaKey(item: InspirationCard) {
  return JSON.stringify([
    item.item_key,
    item.slice?.start_seconds,
    item.slice?.end_seconds,
    item.slice?.preferred_media,
  ]);
}

export function InspirationPlayerProvider({
  workspaceId,
  children,
}: {
  workspaceId: string;
  children: ReactNode;
}) {
  const [activeItem, setActiveItem] = useState<InspirationCard | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [fullPlayback, setFullPlayback] = useState(false);
  const [seekRequest, setSeekRequest] = useState<InspirationSeekRequest | null>(null);
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const playRequestRef = useRef(0);

  const startPlayback = useCallback((item: InspirationCard, preview = false) => {
    setActiveItem(withFullVideoSlice(item));
    setFullPlayback(!preview);
    setSeekRequest(null);
    setIsPlaying(true);
  }, []);
  const stop = useCallback(() => {
    mediaRef.current?.pause();
    mediaRef.current = null;
    setActiveItem(null);
    setFullPlayback(false);
    setSeekRequest(null);
    setIsPlaying(false);
  }, []);
  const openItem = useCallback((item: InspirationCard, options?: OpenItemOptions) => {
    const opened = withFullVideoSlice(item);
    // Use the original row identity because different review anchors can share an item key.
    setSelection({ item: opened, list: options?.list, index: options?.list?.indexOf(item) ?? 0, wiki: options?.wiki });
    if (options?.autoplay && opened.content_type === "video") startPlayback(opened);
    else if (sameItemAnchor(activeItem, opened)) setFullPlayback(true);
    else if (activeItem) stop();
  }, [activeItem, startPlayback, stop]);
  const play = useCallback((item: InspirationCard, options?: { preview?: boolean }) => {
    if (item.content_type !== "video") return;
    if (options?.preview) startPlayback(item, true);
    else openItem(item, { autoplay: true });
  }, [openItem, startPlayback]);
  const dismiss = useCallback((action: "stop" | "minimize") => {
    if (!selection) return;
    if (action === "stop") {
      mediaRef.current?.pause();
      setIsPlaying(false);
    } else if (!activeItem) {
      startPlayback(selection.item);
    }
    setSelection({ ...selection, closing: action });
  }, [activeItem, selection, startPlayback]);
  const finishClose = useCallback(() => {
    if (!selection?.closing) return;
    if (selection.closing === "stop") stop();
    setSelection(null);
  }, [selection, stop]);
  const togglePlayback = useCallback(() => {
    if (!activeItem) return;
    setIsPlaying((playing) => !playing);
  }, [activeItem]);
  const seek = useCallback((item: InspirationCard, seconds: number) => {
    if (item.content_type !== "video") return;
    setActiveItem(withFullVideoSlice(item));
    setFullPlayback(true);
    setSeekRequest({ seconds });
    setIsPlaying(true);
  }, []);
  const expandPlayback = useCallback(() => setFullPlayback(true), []);
  const consumeSeekRequest = useCallback(() => setSeekRequest(null), []);

  const playMedia = useCallback((media: HTMLMediaElement) => {
    const request = ++playRequestRef.current;
    const src = media.currentSrc || media.src;
    void media.play().catch(() => {
      if (playRequestRef.current === request && mediaRef.current === media &&
        (media.currentSrc || media.src) === src) {
        setIsPlaying(false);
      }
    });
  }, []);

  const value = useMemo<InspirationPlayerContextValue>(() => ({
    activeItem,
    detailItem: selection?.item ?? null,
    isPlaying,
    play,
    openItem,
    stop,
    togglePlayback,
  }), [activeItem, selection, isPlaying, play, openItem, stop, togglePlayback]);
  const internal = useMemo<InternalPlayerValue>(() => ({
    workspaceId,
    selection,
    dismiss,
    finishClose,
    startPlayback,
    mediaRef,
    playRequestRef,
    fullPlayback,
    seekRequest,
    setIsPlaying,
    playMedia,
    seek,
    expandPlayback,
    consumeSeekRequest,
  }), [workspaceId, selection, dismiss, finishClose, startPlayback, fullPlayback, seekRequest, playMedia, seek, expandPlayback, consumeSeekRequest]);

  return (
    <PlayerContext.Provider value={value}>
      <InternalPlayerContext.Provider value={internal}>{children}</InternalPlayerContext.Provider>
    </PlayerContext.Provider>
  );
}

export function useInspirationPlayer(): InspirationPlayerContextValue {
  const value = useContext(PlayerContext);
  if (!value) throw new Error("useInspirationPlayer must be used within InspirationPlayerProvider");
  return value;
}

function useInternalPlayer() {
  const player = useInspirationPlayer();
  const internal = useContext(InternalPlayerContext);
  if (!internal) throw new Error("InspirationPlayerSurface must be used within InspirationPlayerProvider");
  return { ...player, ...internal };
}

const stageClass = cn(
  "min-h-0 min-w-0 overflow-hidden rounded-l-[inherit] bg-[oklch(.155_.004_286)] min-[900px]:flex-1",
  "max-[900px]:h-1/2 max-[900px]:shrink-0 max-[900px]:rounded-t-[inherit] max-[900px]:rounded-bl-none max-[600px]:h-[56%]",
);
const landscapeClass = "max-[900px]:aspect-video max-[900px]:h-auto max-[900px]:max-h-[56%] max-[900px]:w-full max-[900px]:p-0 max-[600px]:h-auto";

export function InspirationPlayerSurface({
  categories,
  isAdmin,
}: {
  categories: InspirationCategory[];
  isAdmin: boolean;
}) {
  const { t } = useT("inspiration");
  const {
    workspaceId, activeItem, detailItem, selection, isPlaying, fullPlayback, startPlayback,
    openItem, dismiss, finishClose, stop, togglePlayback, seek,
  } = useInternalPlayer();
  const container = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [editorCancels] = useState(() => new Set<() => void>());
  const queryClient = useQueryClient();
  const detailQuery = useQuery({
    queryKey: inspirationKeys.item(
      workspaceId,
      detailItem?.platform ?? "",
      detailItem?.platform_item_id ?? "",
    ),
    queryFn: () => api.getInspirationItem(
      workspaceId,
      detailItem!.platform,
      detailItem!.platform_item_id,
    ),
    // Reopening the dialog during a save must not fetch the pre-write detail.
    enabled: (query) => detailItem !== null && !queryClient.isMutating({ mutationKey: query.queryKey, exact: true }),
    staleTime: 0,
  });
  const detail = useMemo(() => {
    if (inspirationUnavailable(detailQuery.error)) return;
    const fetched = detailQuery.data;
    if (!fetched || !detailItem || fetched.item_key !== detailItem.item_key) return fetched;
    return {
      ...fetched,
      slice: detailItem.slice,
      post: detailItem.post ? { ...fetched.post, ...detailItem.post } : fetched.post,
    };
  }, [detailQuery.data, detailQuery.error, detailItem]);
  const originalUrl = externalHttpUrl(detail?.url);
  const { list, index = 0, wiki, closing } = selection ?? {};
  const canNavigate = list && list.length > 1;
  const move = (offset: number, keyEvent?: SyntheticEvent) => {
    // Base UI marks the parent before focus moves from the thumbnail into the preview.
    if (container.current?.hasAttribute("data-nested-dialog-open")) return;
    keyEvent?.preventDefault();
    const next = list?.[index + offset];
    if (next) openItem(next, { list, autoplay: next.content_type === "video" });
  };
  const arrowClass = cn(
    "aria-disabled:opacity-50 max-[900px]:size-9 min-[900px]:absolute min-[900px]:top-1/2 min-[900px]:size-11 min-[900px]:-translate-y-1/2",
    "min-[900px]:rounded-full min-[900px]:bg-card min-[900px]:shadow-floating min-[900px]:in-data-nested-dialog-open:invisible",
  );

  return (
    <>
      <Dialog
        open={!!selection && !closing}
        onOpenChange={(open, event) => {
          if (open) return;
          if (event.reason === "escape-key" && editorCancels.size) {
            event.cancel();
            editorCancels.values().next().value?.();
            return;
          }
          dismiss("stop");
        }}
        onOpenChangeComplete={(open) => { if (!open) finishClose(); }}
      >
        {/* Wiki previews keep the same media element and position across minimize/restore. */}
        <DialogPortal keepMounted={!!activeItem}>
          <DialogOverlay className="bg-black/38 dark:bg-backdrop-scrim" />
          <SafeAreaLayer>
            <DialogPopup
              ref={container}
              showCloseButton={false}
              initialFocus={closeButton}
              aria-label={t(($) => $.player.details_label)}
              aria-modal="true"
              className={cn(
                "flex max-h-full max-w-full gap-0 overflow-visible rounded-xl bg-card p-0 text-foreground ring-0 sm:max-w-full",
                "h-[min(820px,calc(100%-48px))] w-[min(1280px,calc(100%-136px))] data-starting-style:scale-97 data-ending-style:scale-97",
                "max-[900px]:h-[min(820px,calc(100%-32px))] max-[900px]:w-[calc(100%-32px)] max-[900px]:flex-col max-[600px]:size-full max-[600px]:rounded-none",
              )}
              onKeyDown={(event) => {
                if (!canNavigate || closing || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
                if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                const target = event.target as HTMLElement;
                if (isEditableShortcutTarget(target) || target.closest("video,audio,[role=slider],[role=tab]")) return;
                if (target.closest("[role=dialog]") !== event.currentTarget) return;
                move(event.key === "ArrowLeft" ? -1 : 1, event);
              }}
            >
              {activeItem ? (
                <ActiveMedia key={mediaKey(activeItem)} item={activeItem} visible={!!detailItem} />
              ) : detailItem?.content_type === "post" ? (
                <PostStage key={detailItem.item_key} workspaceId={workspaceId} item={detail ?? detailItem} images={detail?.images} />
              ) : detailItem ? (
                <div className={cn(stageClass, "relative grid place-items-center p-5", landscapeClass)}>
                  <InspirationCover item={detailItem} className="max-h-full w-full rounded-lg" />
                  <Button className="absolute size-12 rounded-lg" size="icon" onClick={() => startPlayback(detailItem)} aria-label={t(($) => $.player.play_video)}>
                    <Play className="fill-current" aria-hidden />
                  </Button>
                </div>
              ) : null}
              {detailItem && (
                <div className="flex min-h-0 min-w-0 flex-col min-[900px]:w-[clamp(360px,30%,420px)] max-[900px]:flex-1">
                  <header className="flex min-h-12 shrink-0 items-center gap-2 border-b border-border pr-2 pl-4 max-[600px]:gap-1 max-[600px]:pl-2">
                    <PlatformBadge platform={detailItem.platform} className="truncate bg-muted text-muted-foreground" />
                    <span className="truncate text-caption text-muted-foreground">{detailItem.content_type === "video" ? t(($) => $.common.video_clip) : t(($) => $.common.post)}</span>
                    <div className="ml-auto flex items-center">
                      {canNavigate && (
                        <>
                          <Button size="icon" variant="ghost" className={cn(arrowClass, "right-[calc(100%+12px)]")} aria-disabled={!index} aria-label={t(($) => $.player.previous)} onClick={() => move(-1)}>
                            <ChevronLeft aria-hidden />
                          </Button>
                          <span className="px-1 text-caption text-muted-foreground tabular-nums min-[900px]:sr-only" aria-live="polite">{index + 1}/{list.length}</span>
                          <Button size="icon" variant="ghost" className={cn(arrowClass, "left-[calc(100%+12px)]")} aria-disabled={index === list.length - 1} aria-label={t(($) => $.player.next)} onClick={() => move(1)}>
                            <ChevronRight aria-hidden />
                          </Button>
                        </>
                      )}
                      {originalUrl && (
                        <a
                          className="grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          href={originalUrl}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={t(($) => $.player.open_original)}
                        >
                          <ExternalLink className="size-4" aria-hidden />
                        </a>
                      )}
                      {wiki && detailItem.content_type === "video" && (
                        <Button size="icon" variant="ghost" onClick={() => dismiss("minimize")} aria-label={t(($) => $.player.minimize)} title={t(($) => $.player.minimize)}>
                          <Minimize2 aria-hidden />
                        </Button>
                      )}
                      <DialogClose render={<Button ref={closeButton} size="icon" variant="ghost" aria-label={t(($) => $.player.close_details)} />}>
                        <X aria-hidden />
                      </DialogClose>
                    </div>
                  </header>
                  <div key={`${index}:${detailItem.item_key}`} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 wrap-anywhere">
                    {detailQuery.isPending && (
                      <div className="space-y-4" aria-label={t(($) => $.player.loading_details)} aria-busy="true">
                        <Skeleton className="h-6 w-4/5" />
                        <Skeleton className="h-4 w-1/2" />
                        <Skeleton className="h-20" />
                        <Skeleton className="h-32" />
                      </div>
                    )}
                    {detailQuery.isError && <DetailError error={detailQuery.error} retry={() => void detailQuery.refetch()} />}
                    {detail && (
                      <ItemEditorCancels.Provider value={editorCancels}>
                        <DetailText workspaceId={workspaceId} detail={detail} categories={categories} isAdmin={isAdmin} />
                        <CommentPreviewContainer.Provider value={container}>
                          <TimelineSection workspaceId={workspaceId} detail={detail} onSeek={(seconds) => seek(detail, seconds)} />
                        </CommentPreviewContainer.Provider>
                        {detail.content_type === "post" && !!detail.paragraphs?.length && <PostText detail={detail} />}
                      </ItemEditorCancels.Provider>
                    )}
                  </div>
                </div>
              )}
            </DialogPopup>
          </SafeAreaLayer>
        </DialogPortal>
      </Dialog>
      {activeItem && !detailItem ? (
        <div className="pointer-events-auto fixed bottom-4 left-1/2 z-40 flex w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-3 rounded-xl bg-foreground p-2 text-background shadow-floating" role="region" aria-label={t(($) => $.player.playing_region)}>
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-background"
            onClick={() => openItem(activeItem, { wiki: true })}
            aria-label={t(($) => $.player.open_playing, { title: activeItem.title })}
          >
            <InspirationCover item={activeItem} className="w-14 shrink-0 rounded-md" sizes="56px" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body font-medium">{activeItem.title}</span>
              {activeItem.slice ? <span className="text-caption opacity-75">{t(($) => $.player.clip_range, { start: formatInspirationDuration(activeItem.slice.start_seconds), end: formatInspirationDuration(fullPlayback ? activeItem.duration_seconds : activeItem.slice.end_seconds) })}</span> : null}
            </span>
          </button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="text-background hover:bg-background/15 hover:text-background"
            onClick={togglePlayback}
            aria-label={isPlaying ? t(($) => $.player.pause) : t(($) => $.player.resume)}
          >
            {isPlaying ? <Pause className="fill-current" aria-hidden="true" /> : <Play className="fill-current" aria-hidden="true" />}
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="text-background hover:bg-background/15 hover:text-background"
            onClick={stop}
            aria-label={t(($) => $.player.close_playback)}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      ) : null}
    </>
  );
}

function ActiveMedia({ item, visible }: { item: InspirationCard; visible: boolean }) {
  const {
    workspaceId, isPlaying, mediaRef, playRequestRef, fullPlayback, seekRequest, setIsPlaying,
    playMedia, expandPlayback, consumeSeekRequest,
  } = useInternalPlayer();
  const { t } = useT("inspiration");
  const [ratio, setRatio] = useState(16 / 9);
  const [fallback, setFallback] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const switchingSource = useRef(false);
  const resumeTime = useRef<number | null>(null);
  const positioned = useRef(false);
  const internalSeek = useRef(false);
  const wasVisible = useRef(visible);
  const slice = item.slice;
  const setMediaNode = useCallback((node: HTMLMediaElement | null) => { mediaRef.current = node; }, [mediaRef]);

  // A portal can mount the media later than the provider's selection change.
  useEffect(() => {
    const media = mediaRef.current!;
    return () => {
      playRequestRef.current += 1;
      media.pause();
      if (!media.isConnected) {
        media.removeAttribute("src");
        media.load();
      }
    };
  }, [mediaRef, playRequestRef]);
  useEffect(() => {
    if (seekRequest) return;
    playRequestRef.current += 1;
    const media = mediaRef.current!;
    if (isPlaying) playMedia(media);
    else media.pause();
  }, [item, isPlaying, mediaRef, playMedia, playRequestRef, seekRequest]);

  const retryMedia = useCallback(() => {
    resumeTime.current = positioned.current ? mediaRef.current?.currentTime ?? null : null;
    positioned.current = false;
    switchingSource.current = true;
    playRequestRef.current += 1;
    setFallback(false);
    setMediaError(false);
    setIsPlaying(true);
  }, [mediaRef, playRequestRef, setIsPlaying]);

  useEffect(() => {
    const reopened = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (reopened && mediaError) retryMedia();
  }, [mediaError, retryMedia, visible]);

  useEffect(() => {
    const media = mediaRef.current;
    if (!slice || !isPlaying || seekRequest || !media || media.readyState < HTMLMediaElement.HAVE_METADATA) return;
    if (media.ended || (!fullPlayback && (media.currentTime < slice.start_seconds || media.currentTime >= slice.end_seconds))) {
      internalSeek.current = true;
      media.currentTime = slice.start_seconds;
    }
  }, [fullPlayback, isPlaying, mediaRef, seekRequest, slice]);

  useEffect(() => {
    const media = mediaRef.current;
    if (!seekRequest || !media || media.readyState < HTMLMediaElement.HAVE_METADATA) return;
    if (media.currentTime !== seekRequest.seconds) {
      internalSeek.current = true;
      media.currentTime = seekRequest.seconds;
    }
    positioned.current = true;
    consumeSeekRequest();
  }, [consumeSeekRequest, mediaRef, seekRequest]);

  if (!slice) return null;
  const variant = slice.preferred_media;
  const src = inspirationMediaUrl(api.getBaseUrl(), item.platform, item.platform_item_id, variant, fallback, workspaceId);

  const mediaHandlers = {
    onLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => {
      const media = event.currentTarget;
      if (media instanceof HTMLVideoElement && media.videoWidth > 0 && media.videoHeight > 0) {
        setRatio(media.videoWidth / media.videoHeight);
      }
      const position = seekRequest?.seconds ?? resumeTime.current;
      if (position !== null && position !== undefined) {
        if (media.currentTime !== position) {
          internalSeek.current = true;
          media.currentTime = position;
        }
        if (seekRequest) consumeSeekRequest();
      } else if (media.ended || media.currentTime < slice.start_seconds || (!fullPlayback && media.currentTime >= slice.end_seconds)) {
        internalSeek.current = true;
        media.currentTime = slice.start_seconds;
      }
      positioned.current = true;
      resumeTime.current = null;
      switchingSource.current = false;
      if (isPlaying && !seekRequest) playMedia(media);
    },
    onPlay: () => setIsPlaying(true),
    onPause: () => {
      if (!switchingSource.current) setIsPlaying(false);
    },
    onSeeking: () => {
      if (!switchingSource.current && !internalSeek.current) {
        positioned.current = true;
        expandPlayback();
      }
    },
    onSeeked: () => { internalSeek.current = false; },
    onTimeUpdate: (event: SyntheticEvent<HTMLMediaElement>) => {
      if (!fullPlayback && event.currentTarget.currentTime >= slice.end_seconds) {
        event.currentTarget.pause();
        if (event.currentTarget.currentTime !== slice.end_seconds) {
          internalSeek.current = true;
          event.currentTarget.currentTime = slice.end_seconds;
        }
        setIsPlaying(false);
      }
    },
    onError: (event: SyntheticEvent<HTMLMediaElement>) => {
      if (!fallback) {
        resumeTime.current = positioned.current ? event.currentTarget.currentTime : null;
        playRequestRef.current += 1;
        switchingSource.current = true;
        setFallback(true);
      } else {
        switchingSource.current = false;
        setMediaError(true);
        setIsPlaying(false);
      }
    },
  };

  return (
    <div className={cn(
      stageClass, "relative grid place-items-center p-5 [container-type:size] max-[900px]:p-3",
      ratio > 1 && landscapeClass,
    )}>
      {variant === "video" ? (
        <video
          ref={setMediaNode}
          className="max-h-full max-w-full rounded-lg object-contain max-[900px]:rounded-none"
          style={{ width: `min(100cqw, 100cqh * ${ratio})`, aspectRatio: ratio }}
          src={src}
          controls
          playsInline
          preload="metadata"
          {...mediaHandlers}
        />
      ) : (
        <div className="w-full max-w-lg space-y-3">
          <InspirationCover item={item} className="max-h-[65cqh] rounded-lg" />
          <audio ref={setMediaNode} className="w-full" src={src} controls preload="metadata" {...mediaHandlers} />
        </div>
      )}
      <span className="sr-only">{t(($) => $.player.play_from_to, { start: formatInspirationDuration(slice.start_seconds), end: formatInspirationDuration(fullPlayback ? item.duration_seconds : slice.end_seconds) })}</span>
      {mediaError ? (
        <div className="absolute inset-x-4 top-4 flex items-center justify-between gap-3 rounded-lg bg-card p-3" role="alert">
          <p className="text-caption text-destructive">{t(($) => $.player.media_failed)}</p>
          <Button type="button" size="xs" variant="outline" onClick={retryMedia}>{t(($) => $.common.retry)}</Button>
        </div>
      ) : null}
    </div>
  );
}

function PostStage({ workspaceId, item, images }: {
  workspaceId: string;
  item: InspirationCard;
  images?: string[];
}) {
  const { t } = useT("inspiration");
  const [page, setPage] = useState(0);
  const current = images?.[page] ? page : 0;
  const variant = images?.[current];
  const arrowClass = "absolute top-1/2 size-9 -translate-y-1/2 rounded-full bg-black/50 text-white hover:bg-black/80";
  return (
    <div className={cn(stageClass, "flex flex-col items-center gap-3 p-5 max-[900px]:p-3")}>
      <div className="relative grid min-h-0 w-full flex-1 place-items-center [container-type:size]">
        {images && variant ? (
          <>
            <PostImage workspaceId={workspaceId} item={item} variant={variant} alt={`${item.title} ${current + 1}`} className="absolute inset-0 size-full rounded-none border-0 bg-transparent object-contain" />
            {images.length > 1 && (
              <>
                <Button size="icon" className={cn(arrowClass, "left-0")} aria-label={t(($) => $.player.previous_image)} disabled={!current} onClick={() => setPage(current - 1)}>
                  <ChevronLeft aria-hidden />
                </Button>
                <Button size="icon" className={cn(arrowClass, "right-0")} aria-label={t(($) => $.player.next_image)} disabled={current === images.length - 1} onClick={() => setPage(current + 1)}>
                  <ChevronRight aria-hidden />
                </Button>
              </>
            )}
          </>
        ) : (
          <InspirationCover item={item} className="h-full max-w-full rounded-lg" />
        )}
      </div>
      {images && images.length > 1 && (
        <div className="flex max-w-full shrink-0 gap-2 overflow-x-auto p-1">
          {images.map((image, index) => (
            <button
              type="button"
              key={image}
              className="aspect-3/4 w-11 shrink-0 rounded-md opacity-60 transition-opacity hover:opacity-100 focus-visible:outline-2 focus-visible:outline-ring aria-current:opacity-100 aria-current:ring-2 aria-current:ring-brand motion-reduce:transition-none"
              aria-current={current === index}
              aria-label={t(($) => $.player.image, { index: index + 1, total: images.length })}
              onClick={() => setPage(index)}
            >
              <PostImage workspaceId={workspaceId} item={item} variant={image} alt="" className="aspect-auto size-full rounded-md border-0 object-cover" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function PostText({ detail }: { detail: InspirationItemDetail }) {
  const { t } = useT("inspiration");
  const highlightRef = useRef<HTMLElement | null>(null);
  const highlightIndex = detail.post?.highlight_paragraph ?? detail.highlight_paragraph ?? 0;
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      highlightRef.current?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [highlightIndex]);

  return (
    <section className="mt-5">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h3 className="text-label font-semibold text-muted-foreground">{t(($) => $.player.original_text)}</h3>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => highlightRef.current?.scrollIntoView({ block: "center" })}
        >
          {t(($) => $.player.go_to_highlight)}
        </Button>
      </div>
      <div className="space-y-2 leading-7 text-muted-foreground">
        {(detail.paragraphs ?? []).map((paragraph, index) => index === highlightIndex ? (
          <mark
            key={index}
            ref={highlightRef}
            data-highlight-paragraph={index}
            className="block rounded-md bg-brand/10 px-2 py-1.5 text-foreground"
          >
            {paragraph}
          </mark>
        ) : <p key={index} className="px-2">{paragraph}</p>)}
      </div>
    </section>
  );
}

function EmptyNotice({
  title,
  description,
  compact = false,
  className,
}: {
  title: string;
  description: string;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div
      role="note"
      className={cn(
        "flex gap-2 rounded-lg bg-muted p-3 text-body text-muted-foreground",
        compact && "items-center px-3 py-2",
        className,
      )}
    >
      <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div className={cn(compact && "flex flex-wrap items-baseline gap-x-1")}>
        <strong className={cn("font-semibold text-foreground", !compact && "block")}>{title}</strong>
        <span>{description}</span>
      </div>
    </div>
  );
}

function CategorySection({
  workspaceId,
  detail,
  categories,
  isAdmin,
}: {
  workspaceId: string;
  detail: InspirationItemDetail;
  categories: InspirationCategory[];
  isAdmin: boolean;
}) {
  const { t, i18n } = useT("inspiration");
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const editButtonRef = useRef<HTMLButtonElement | null>(null);
  const undoOptions = useItemUndoToastOptions(workspaceId);
  const update = useMutation({
    mutationFn: (paths: string[]) => api.updateInspirationItemCategories(
      workspaceId,
      detail.platform,
      detail.platform_item_id,
      paths,
    ),
    onSuccess: async (operation) => {
      setEditing(false);
      requestAnimationFrame(() => editButtonRef.current?.focus());
      const options = undoOptions(operation.operation_id);
      try {
        const savedDetail = await api.getInspirationItem(
          workspaceId,
          detail.platform,
          detail.platform_item_id,
        );
        queryClient.setQueryData(
          inspirationKeys.item(workspaceId, detail.platform, detail.platform_item_id),
          savedDetail,
        );
        toast.success(t(($) => $.player.categories_updated, {
          names: new Intl.ListFormat(i18n.language).format(savedDetail.categories),
        }), options);
      } catch {
        toast.warning(t(($) => $.player.categories_refresh_failed), options);
      }
      await queryClient.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
    },
  });

  const categoryRows = useMemo(() => {
    const rows: { category: InspirationCategory; depth: number }[] = [];
    const visit = (parent: InspirationCategory | null, depth: number) => {
      for (const category of categories) {
        const isChild = parent
          ? category.parent === parent.id || category.parent === parent.path
          : !category.parent;
        if (!isChild) continue;
        rows.push({ category, depth });
        visit(category, depth + 1);
      }
    };
    visit(null, 0);
    return rows;
  }, [categories]);

  const closeEditor = () => {
    if (update.isPending) return;
    setEditing(false);
    setSearch("");
    requestAnimationFrame(() => editButtonRef.current?.focus());
  };
  const toggleCategory = (path: string) => {
    update.reset();
    setDraft((current) => current.includes(path)
      ? current.filter((category) => category !== path)
      : [...current, path]);
  };
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const visibleRows = normalizedSearch
    ? categoryRows.filter(({ category }) => category.path.toLocaleLowerCase().includes(normalizedSearch))
    : categoryRows;
  const unchanged = draft.length === detail.categories.length
    && draft.every((path) => detail.categories.includes(path));

  return (
    <section className="mt-4">
      <div className="mb-2 flex min-h-7 items-center justify-between gap-3">
        <h3 className="text-label font-semibold text-muted-foreground">{t(($) => $.player.categories)}</h3>
        {isAdmin && !editing ? (
          <ItemEditButton
            ref={editButtonRef}
            label={t(($) => $.player.edit_categories)}
            onClick={() => {
              update.reset();
              setDraft(detail.categories);
              setSearch("");
              setEditing(true);
            }}
          />
        ) : null}
      </div>
      {!editing ? (
        <div className="flex flex-wrap gap-1.5">
          <InspirationCategoryTags paths={detail.categories} categories={categories} fullPath />
        </div>
      ) : (
        <ItemEditor busy={update.isPending} onCancel={closeEditor}>
          {draft.length > 0 ? (
            <div className="mb-1.5 flex flex-wrap gap-1.5 border-b border-border px-0.5 pb-2">
              {draft.map((path) => (
                <InspirationCategoryTag
                  key={path}
                  path={path}
                  categories={categories}
                  disabled={update.isPending}
                  onRemove={() => toggleCategory(path)}
                  removeLabel={t(($) => $.player.remove_category, { name: path })}
                />
              ))}
            </div>
          ) : null}
          {categories.length > 8 ? (
            <div className="relative mb-1.5">
              <Search className="pointer-events-none absolute left-2.5 top-2 size-4 text-muted-foreground" aria-hidden="true" />
              <Input
                value={search}
                disabled={update.isPending}
                onChange={(event) => setSearch(event.target.value)}
                className="h-8 pl-8"
                placeholder={t(($) => $.player.categories_search)}
                aria-label={t(($) => $.player.categories_search)}
              />
            </div>
          ) : null}
          <div
            role="group"
            aria-label={t(($) => $.player.categories_tree_label)}
            className="max-h-[196px] space-y-0.5 overflow-y-auto max-sm:max-h-[40vh]"
          >
            {visibleRows.map(({ category, depth }) => {
              const hue = inspirationCategoryRootHue(category.path, categories);
              const parent = categories.find(
                (candidate) => candidate.id === category.parent || candidate.path === category.parent,
              );
              return (
                <label
                  key={category.id}
                  className={cn(
                    "flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-body hover:bg-muted",
                    draft.includes(category.path) && "bg-muted",
                    update.isPending && "cursor-wait opacity-60",
                  )}
                  style={{ paddingLeft: `${8 + depth * 18}px` }}
                >
                  <Checkbox
                    checked={draft.includes(category.path)}
                    disabled={update.isPending}
                    onCheckedChange={() => toggleCategory(category.path)}
                  />
                  {depth === 0 ? (
                    <span
                      className="size-2 shrink-0 rounded-xs"
                      style={{ backgroundColor: hue === undefined ? undefined : `hsl(${hue} 45% 52%)` }}
                      aria-hidden="true"
                    />
                  ) : null}
                  <span className="min-w-0 truncate">{inspirationCategoryName(category.path)}</span>
                  {depth > 0 && parent ? <span className="ml-auto shrink-0 text-caption text-muted-foreground">{parent.path}</span> : null}
                </label>
              );
            })}
            {visibleRows.length === 0 ? (
              <p className="px-2 py-4 text-center text-caption text-muted-foreground">{t(($) => $.player.categories_no_matches)}</p>
            ) : null}
          </div>
          <div className="mt-1.5 flex items-center gap-2 border-t border-border pt-2">
            <span className={cn(
              "min-w-0 flex-1 text-caption text-muted-foreground",
              draft.length === 0 && "text-warning",
            )}>
              {draft.length === 0
                ? t(($) => $.player.categories_min)
                : t(($) => $.player.categories_selected, { count: draft.length })}
            </span>
            <Button type="button" size="xs" variant="ghost" disabled={update.isPending} onClick={closeEditor}>
              {t(($) => $.common.cancel)}
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={update.isPending || unchanged || draft.length === 0}
              onClick={() => update.mutate(draft)}
            >
              {update.isPending
                ? t(($) => $.player.categories_saving)
                : update.isError ? t(($) => $.common.retry) : t(($) => $.common.save)}
            </Button>
          </div>
          {update.isError ? (
            <p role="alert" className="mt-2 flex items-start gap-1.5 text-caption text-destructive">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              {inspirationErrorMessage(update.error, t(($) => $.player.categories_failed), t(($) => $.common.admin_required))}
            </p>
          ) : null}
        </ItemEditor>
      )}
    </section>
  );
}

type TimelineSource = "speech" | "caption" | "visual";

function timelineSource(attribute: string | null): TimelineSource {
  switch (attribute) {
    case null:
    case "S1":
    case "演唱":
      return "speech";
    case "字幕":
      return "caption";
    default:
      return "visual";
  }
}

function TimelineSection({
  workspaceId,
  detail,
  onSeek,
}: {
  workspaceId: string;
  detail: InspirationItemDetail;
  onSeek: (seconds: number) => void;
}) {
  const { t } = useT("inspiration");
  const [filter, setFilter] = useState<"all" | TimelineSource>("all");
  const lines = useMemo(() => (detail.timeline ?? []).flatMap((line, index) => {
    const text = line.text.trim();
    return text ? [{ ...line, text, source: timelineSource(line.attribute), index }] : [];
  }), [detail.timeline]);
  const { activeItem, mediaRef } = useInternalPlayer();
  const [currentStart, setCurrentStart] = useState<number>();
  useEffect(() => {
    const media = mediaRef.current;
    if (!media || !lines.length) return;
    const sync = () => setCurrentStart(lines.findLast((line) => line.start_seconds <= media.currentTime)?.start_seconds);
    sync();
    media.addEventListener("timeupdate", sync);
    return () => media.removeEventListener("timeupdate", sync);
  }, [activeItem, lines, mediaRef]);
  const sourceDetails = {
    speech: { icon: Mic, label: t(($) => $.player.source_speech), short: t(($) => $.player.source_speech_short) },
    caption: { icon: MessageSquareText, label: t(($) => $.player.source_caption), short: t(($) => $.player.source_caption_short) },
    visual: { icon: Eye, label: t(($) => $.player.source_visual), short: t(($) => $.player.source_visual_short) },
  } as const;
  const presentSources = (["speech", "caption", "visual"] as const).filter(
    (source) => lines.some((line) => line.source === source),
  );
  const activeFilter = filter === "all" || presentSources.includes(filter) ? filter : "all";
  const visibleLines = activeFilter === "all" ? lines : lines.filter((line) => line.source === activeFilter);

  const withTabs = detail.platform !== "local" || !!detail.comments;
  const timeline = (
    <section className={withTabs ? undefined : "mt-5"}>
      {!withTabs ? <h3 className="mb-2 text-label font-semibold text-muted-foreground">{t(($) => $.player.timeline)}</h3> : null}
      {lines.length === 0 ? (
        <EmptyNotice
          title={t(($) => $.player.no_timeline_title)}
          description={detail.content_type === "video" ? t(($) => $.player.no_timeline_description) : ""}
        />
      ) : (
        <>
          {!presentSources.includes("speech") ? (
            <EmptyNotice
              compact
              className="mb-3"
              title={t(($) => $.player.no_speech_title)}
              description={t(($) => $.player.no_speech_description)}
            />
          ) : null}
          {presentSources.length >= 2 ? (
            <div className="mb-3 flex flex-wrap gap-1" role="group" aria-label={t(($) => $.player.source_filter_label)}>
              <Button
                type="button"
                size="xs"
                variant={activeFilter === "all" ? "secondary" : "ghost"}
                className="rounded-md"
                aria-pressed={activeFilter === "all"}
                onClick={() => setFilter("all")}
              >
                {t(($) => $.player.source_all)}
                <span className="tabular-nums opacity-75">{lines.length}</span>
              </Button>
              {presentSources.map((source) => {
                const { icon: Icon, short } = sourceDetails[source];
                const count = lines.filter((line) => line.source === source).length;
                return (
                  <Button
                    key={source}
                    type="button"
                    size="xs"
                    variant={activeFilter === source ? "secondary" : "ghost"}
                    className="rounded-md"
                    aria-pressed={activeFilter === source}
                    onClick={() => setFilter(source)}
                  >
                    <Icon aria-hidden="true" />
                    {short}
                    <span className="tabular-nums opacity-75">{count}</span>
                  </Button>
                );
              })}
            </div>
          ) : null}
          <ol className="space-y-1">
            {visibleLines.map((line) => {
              const { icon: Icon, label } = sourceDetails[line.source];
              return (
                <li key={`${line.start_seconds}-${line.index}`}>
                  <button
                    type="button"
                    className={cn(
                      "grid min-h-11 w-full grid-cols-[3.5rem_1fr] items-start gap-3 rounded-md px-2 py-1.5 text-left text-body hover:bg-muted aria-[current=time]:bg-brand/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      line.source === "caption" && "border-l-2 border-brand",
                      line.source === "visual" && "border-l-2 border-warning bg-warning/5",
                    )}
                    aria-current={currentStart === line.start_seconds ? "time" : undefined}
                    onClick={() => onSeek(line.start_seconds)}
                  >
                    <span className="pt-0.5 tabular-nums text-muted-foreground">{formatInspirationDuration(line.start_seconds)}</span>
                    <span>
                      <span className={cn(
                        "mb-0.5 flex items-center gap-1 text-caption font-medium",
                        line.source === "speech" && "text-muted-foreground",
                        line.source === "caption" && "text-brand",
                        line.source === "visual" && "text-warning",
                      )}>
                        <Icon className="size-3" aria-hidden="true" />
                        {label}
                      </span>
                      <span className={cn("block", line.source === "visual" && "text-muted-foreground")}>{line.text}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
  if (!withTabs) return timeline;
  return (
    <FeaturedComments workspaceId={workspaceId} detail={detail} lineCount={lines.length}>
      {timeline}
    </FeaturedComments>
  );
}

function DetailText({
  workspaceId,
  detail,
  categories,
  isAdmin,
}: {
  workspaceId: string;
  detail: InspirationItemDetail;
  categories: InspirationCategory[];
  isAdmin: boolean;
}) {
  const { t, i18n } = useT("inspiration");
  const highlight = detail.highlight.trim();
  const summary = detail.summary.trim();
  const author = typeof detail.author === "string" ? detail.author : detail.author.name;
  const note = detail.platform === "local" ? detail.description.trim() : detail.submitted_by?.note?.trim();
  return (
    <>
      <h2 className="text-title-sm font-semibold leading-snug tracking-[-0.02em]">{detail.title}</h2>
      <div className="mt-1 flex flex-wrap gap-2 text-caption text-muted-foreground">
        {author ? <span>{author}</span> : null}
        {detail.published_at ? (
          <time dateTime={detail.published_at}>{new Date(detail.published_at).toLocaleString(i18n.language)}</time>
        ) : detail.imported_at ? (
          <time dateTime={detail.imported_at}>
            {t(($) => $.player.imported_at, { time: new Date(detail.imported_at).toLocaleString(i18n.language) })}
          </time>
        ) : null}
      </div>
      {note ? <p className="mt-2 text-body text-muted-foreground">{note}</p> : null}
      <CategorySection
        workspaceId={workspaceId}
        detail={detail}
        categories={categories}
        isAdmin={isAdmin}
      />
      <PurposeSection workspaceId={workspaceId} detail={detail} isAdmin={isAdmin} />
      {highlight ? (
        <section className="mt-4 rounded-lg bg-brand/10 p-3">
          <h3 className="mb-1 text-label font-semibold text-muted-foreground">{t(($) => $.player.highlight_title)}</h3>
          <p className="text-body font-medium">{highlight}</p>
        </section>
      ) : null}
      {summary ? (
        <p className="mt-4 whitespace-pre-line text-body leading-6 text-muted-foreground">{summary}</p>
      ) : (
        <EmptyNotice
          compact
          className="mt-4"
          title={t(($) => $.player.no_summary_title)}
          description={t(($) => $.player.no_summary_description)}
        />
      )}
    </>
  );
}

function DetailError({ error, retry }: { error: Error; retry: () => void }) {
  const { t } = useT("inspiration");
  const unavailable = inspirationUnavailable(error);
  return (
    <div className="grid justify-items-center gap-3 px-4 py-12 text-center" role="alert">
      <h2 className="text-body font-semibold">{unavailable ? t(($) => $.player.unavailable_title) : t(($) => $.player.details_failed_title)}</h2>
      <p className="max-w-xs text-body text-muted-foreground">
        {unavailable
          ? t(($) => $.player.unavailable_description)
          : inspirationErrorMessage(error, t(($) => $.player.details_failed_description), t(($) => $.common.admin_required))}
      </p>
      {!unavailable ? <Button type="button" variant="outline" onClick={retry}><RotateCcw aria-hidden="true" />{t(($) => $.common.reload)}</Button> : null}
    </div>
  );
}
