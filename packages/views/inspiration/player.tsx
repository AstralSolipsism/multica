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
  ApiError,
  api,
  inspirationKeys,
  inspirationMediaUrl,
  type InspirationCard,
  type InspirationCategory,
  type InspirationItemDetail,
} from "@multica/core/api";
import { Button } from "@multica/ui/components/ui/button";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { Input } from "@multica/ui/components/ui/input";
import {
  AlertCircle,
  ExternalLink,
  Eye,
  ImageIcon,
  Info,
  Loader2,
  MessageSquareText,
  Mic,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Search,
  X,
} from "@multica/ui/icons";
import { toast } from "sonner";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { InspirationCover, useInspirationImageSource } from "./item-cover";
import { inspirationErrorMessage } from "./errors";
import { formatInspirationDuration, sameItemAnchor } from "./format";
import {
  InspirationCategoryTag,
  InspirationCategoryTags,
  inspirationCategoryName,
  inspirationCategoryRootHue,
} from "./category-tags";
import { useInspirationUndo } from "./use-inspiration-undo";
import type { InspirationPlayerContextValue } from "./types";

interface InspirationSeekRequest {
  seconds: number;
}

interface InternalPlayerValue {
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

function mediaKey(item: InspirationCard | null) {
  if (!item) return null;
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
  const [drawerItem, setDrawerItem] = useState<InspirationCard | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [fullPlayback, setFullPlayback] = useState(false);
  const [seekRequest, setSeekRequest] = useState<InspirationSeekRequest | null>(null);
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const playRequestRef = useRef(0);
  const seekRequestRef = useRef<InspirationSeekRequest | null>(null);
  const activeMediaKey = mediaKey(activeItem);

  const play = useCallback((item: InspirationCard, options?: { preview?: boolean }) => {
    if (item.content_type !== "video") return;
    setActiveItem(withFullVideoSlice(item));
    setFullPlayback(!options?.preview);
    seekRequestRef.current = null;
    setSeekRequest(null);
    setIsPlaying(true);
  }, []);
  const openItem = useCallback((item: InspirationCard, options?: { autoplay?: boolean }) => {
    const opened = withFullVideoSlice(item);
    setDrawerItem(opened);
    if (options?.autoplay) play(opened);
    else if (sameItemAnchor(activeItem, opened)) setFullPlayback(true);
  }, [activeItem, play]);
  const closeItem = useCallback(() => setDrawerItem(null), []);
  const stop = useCallback(() => {
    mediaRef.current?.pause();
    mediaRef.current = null;
    setActiveItem(null);
    setFullPlayback(false);
    seekRequestRef.current = null;
    setSeekRequest(null);
    setIsPlaying(false);
  }, []);
  const togglePlayback = useCallback(() => {
    if (!activeItem) return;
    setIsPlaying((playing) => !playing);
  }, [activeItem]);
  const seek = useCallback((item: InspirationCard, seconds: number) => {
    if (item.content_type !== "video") return;
    setActiveItem(withFullVideoSlice(item));
    setFullPlayback(true);
    const request = { seconds };
    seekRequestRef.current = request;
    setSeekRequest(request);
    setIsPlaying(true);
  }, []);
  const expandPlayback = useCallback(() => setFullPlayback(true), []);
  const consumeSeekRequest = useCallback(() => {
    seekRequestRef.current = null;
    setSeekRequest(null);
  }, []);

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

  useEffect(() => {
    if (seekRequestRef.current) return;
    playRequestRef.current += 1;
    const media = mediaRef.current;
    if (!media || !activeItem?.slice) return;
    if (!isPlaying) {
      media.pause();
      return;
    }
    playMedia(media);
  }, [activeItem, isPlaying, playMedia]);

  useEffect(() => {
    const media = activeMediaKey ? mediaRef.current : null;
    return () => {
      playRequestRef.current += 1;
      if (!media) return;
      media.pause();
      media.removeAttribute("src");
      media.load();
      if (mediaRef.current === media) mediaRef.current = null;
    };
  }, [activeMediaKey]);

  const value = useMemo<InspirationPlayerContextValue>(() => ({
    activeItem,
    drawerItem,
    isPlaying,
    play,
    openItem,
    closeItem,
    stop,
    togglePlayback,
  }), [activeItem, drawerItem, isPlaying, play, openItem, closeItem, stop, togglePlayback]);
  const internal = useMemo<InternalPlayerValue>(() => ({
    workspaceId,
    mediaRef,
    playRequestRef,
    fullPlayback,
    seekRequest,
    setIsPlaying,
    playMedia,
    seek,
    expandPlayback,
    consumeSeekRequest,
  }), [workspaceId, fullPlayback, seekRequest, playMedia, seek, expandPlayback, consumeSeekRequest]);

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

function externalHttpUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export function InspirationPlayerSurface({
  categories,
  isAdmin,
}: {
  categories: InspirationCategory[];
  isAdmin: boolean;
}) {
  const { t } = useT("inspiration");
  const {
    workspaceId,
    activeItem,
    drawerItem,
    isPlaying,
    mediaRef,
    playRequestRef,
    fullPlayback,
    seekRequest,
    setIsPlaying,
    playMedia,
    play,
    seek,
    expandPlayback,
    consumeSeekRequest,
    openItem,
    closeItem,
    stop,
    togglePlayback,
  } = useInternalPlayer();
  const highlightRef = useRef<HTMLElement | null>(null);
  const detailQuery = useQuery({
    queryKey: inspirationKeys.item(
      workspaceId,
      drawerItem?.platform ?? "",
      drawerItem?.platform_item_id ?? "",
    ),
    queryFn: () => api.getInspirationItem(
      workspaceId,
      drawerItem!.platform,
      drawerItem!.platform_item_id,
    ),
    enabled: drawerItem !== null,
  });
  const detail = useMemo(() => {
    const fetched = detailQuery.data;
    if (!fetched || !drawerItem || fetched.item_key !== drawerItem.item_key) return fetched;
    return {
      ...fetched,
      slice: drawerItem.slice,
      post: drawerItem.post ? { ...fetched.post, ...drawerItem.post } : fetched.post,
    };
  }, [detailQuery.data, drawerItem]);
  const drawerIsActive = sameItemAnchor(activeItem, drawerItem);
  const originalUrl = externalHttpUrl(detail?.url);

  useEffect(() => {
    if (!detail || drawerItem?.content_type !== "post") return;
    const frame = requestAnimationFrame(() => {
      highlightRef.current?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [
    detail,
    drawerItem?.content_type,
    drawerItem?.item_key,
    drawerItem?.slice?.start_seconds,
    drawerItem?.slice?.end_seconds,
    drawerItem?.slice?.preferred_media,
    drawerItem?.post?.highlight_paragraph,
  ]);

  if (!activeItem && !drawerItem) return null;

  return (
    <>
      <div className={cn(
        "pointer-events-none fixed inset-y-4 right-4 z-50 w-[min(28rem,calc(100vw-2rem))] max-sm:inset-y-2 max-sm:right-2 max-sm:w-[calc(100vw-1rem)]",
        drawerItem && activeItem && !drawerIsActive && "max-sm:bottom-40",
      )}>
        <aside
          aria-label={t(($) => $.player.details_label)}
          role="dialog"
          aria-modal="false"
          className={cn(
            "pointer-events-auto flex h-full flex-col overflow-hidden rounded-xl border border-border bg-card shadow-floating",
            !drawerItem && "hidden",
          )}
          onKeyDown={(event) => {
            if (event.key === "Escape") closeItem();
          }}
        >
          {drawerItem ? (
              <header className="flex min-h-12 shrink-0 items-center gap-2 border-b border-border px-4">
                <span className="rounded-md bg-muted px-2 py-0.5 text-caption text-muted-foreground">{drawerItem.platform}</span>
                <span className="text-caption text-muted-foreground">{drawerItem.content_type === "video" ? t(($) => $.common.video_clip) : t(($) => $.common.post)}</span>
                {originalUrl ? (
                  <a
                    className="ml-auto grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    href={originalUrl}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={t(($) => $.player.open_original)}
                  >
                    <ExternalLink className="size-4" aria-hidden="true" />
                  </a>
                ) : <span className="ml-auto" />}
                <Button type="button" size="icon-sm" variant="ghost" onClick={closeItem} aria-label={t(($) => $.player.close_details)}>
                  <X aria-hidden="true" />
                </Button>
              </header>
          ) : null}
          {activeItem ? (
            <ActiveMedia
              key={mediaKey(activeItem)}
              workspaceId={workspaceId}
              item={activeItem}
              visible={drawerIsActive}
              isPlaying={isPlaying}
              mediaRef={mediaRef}
              playRequestRef={playRequestRef}
              fullPlayback={fullPlayback}
              seekRequest={seekRequest}
              setIsPlaying={setIsPlaying}
              playMedia={playMedia}
              expandPlayback={expandPlayback}
              consumeSeekRequest={consumeSeekRequest}
            />
          ) : null}
          {drawerItem ? (
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
                {detailQuery.isPending ? (
                  <div className="grid min-h-40 place-items-center gap-2 text-muted-foreground" aria-label={t(($) => $.player.loading_details)}>
                    <Loader2 className="size-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    <span className="text-body">{t(($) => $.player.loading_details)}…</span>
                  </div>
                ) : null}
                {detailQuery.isError ? <DetailError error={detailQuery.error} retry={() => void detailQuery.refetch()} /> : null}
                {detail ? (
                  <DetailBody
                    workspaceId={workspaceId}
                    detail={detail}
                    categories={categories}
                    isAdmin={isAdmin}
                    highlightRef={highlightRef}
                    mediaVisible={drawerIsActive}
                    onPlay={() => play(detail)}
                    onSeek={(seconds) => seek(detail, seconds)}
                  />
                ) : null}
              </div>
          ) : null}
        </aside>
      </div>

      {activeItem && !drawerIsActive ? (
        <div className={cn(
          "pointer-events-auto fixed bottom-4 left-1/2 z-40 flex w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-3 rounded-xl bg-foreground p-2 text-background shadow-floating",
          drawerItem && "bottom-24 z-60",
        )} role="region" aria-label={t(($) => $.player.playing_region)}>
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-background"
            onClick={() => openItem(activeItem)}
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

function ActiveMedia({
  workspaceId,
  item,
  visible,
  isPlaying,
  mediaRef,
  playRequestRef,
  fullPlayback,
  seekRequest,
  setIsPlaying,
  playMedia,
  expandPlayback,
  consumeSeekRequest,
}: {
  workspaceId: string;
  item: InspirationCard;
  visible: boolean;
  isPlaying: boolean;
  mediaRef: RefObject<HTMLMediaElement | null>;
  playRequestRef: RefObject<number>;
  fullPlayback: boolean;
  seekRequest: InspirationSeekRequest | null;
  setIsPlaying: (playing: boolean) => void;
  playMedia: (media: HTMLMediaElement) => void;
  expandPlayback: () => void;
  consumeSeekRequest: () => void;
}) {
  const { t } = useT("inspiration");
  const [fallback, setFallback] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const switchingSource = useRef(false);
  const resumeTime = useRef<number | null>(null);
  const positioned = useRef(false);
  const internalSeek = useRef(false);
  const wasVisible = useRef(visible);
  const slice = item.slice;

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
    playMedia(media);
    consumeSeekRequest();
  }, [consumeSeekRequest, mediaRef, playMedia, seekRequest]);

  if (!slice) return null;
  const variant = slice.preferred_media;
  const src = inspirationMediaUrl(api.getBaseUrl(), item.platform, item.platform_item_id, variant, fallback, workspaceId);

  const mediaHandlers = {
    onLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => {
      const media = event.currentTarget;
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
      if (isPlaying) playMedia(media);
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
  const setMediaNode = (node: HTMLMediaElement | null) => { mediaRef.current = node; };

  return (
    <div className={cn("shrink-0 bg-black p-3 text-white", !visible && "hidden")}>
      {variant === "video" ? (
        <video
          ref={setMediaNode}
          className="aspect-video w-full rounded-lg bg-black"
          src={src}
          controls
          playsInline
          preload="metadata"
          {...mediaHandlers}
        />
      ) : (
        <audio
          ref={setMediaNode}
          className="w-full"
          src={src}
          controls
          preload="metadata"
          {...mediaHandlers}
        />
      )}
      <div className="mt-2 flex items-center justify-between gap-3 text-caption text-white/70">
        <span>{t(($) => $.player.play_from_to, { start: formatInspirationDuration(slice.start_seconds), end: formatInspirationDuration(fullPlayback ? item.duration_seconds : slice.end_seconds) })}</span>
        <span>{variant === "audio" ? t(($) => $.player.audio_clip) : t(($) => $.common.video_clip)}</span>
      </div>
      {mediaError ? (
        <div className="mt-2 flex items-center justify-between gap-3" role="alert">
          <p className="text-caption text-destructive">{t(($) => $.player.media_failed)}</p>
          <Button type="button" size="xs" variant="outline" onClick={retryMedia}>{t(($) => $.common.retry)}</Button>
        </div>
      ) : null}
    </div>
  );
}

function PostImage({
  workspaceId,
  item,
  variant,
  index,
}: {
  workspaceId: string;
  item: InspirationItemDetail;
  variant: string;
  index: number;
}) {
  const image = useInspirationImageSource(item, variant, workspaceId);
  const { t } = useT("inspiration");
  if (image.failed) {
    return (
      <div className="grid aspect-video w-full place-content-center justify-items-center gap-2 rounded-lg border border-border bg-muted p-4 text-muted-foreground">
        <ImageIcon className="size-7 stroke-[1.4]" aria-hidden="true" />
        <span className="text-caption">{t(($) => $.common.no_cover)}</span>
      </div>
    );
  }
  return (
    <img
      className="w-full rounded-lg border border-border bg-muted"
      src={image.src}
      alt={`${item.title} ${index + 1}`}
      loading="lazy"
      decoding="async"
      onError={image.onError}
    />
  );
}

function DetailBody({
  workspaceId,
  detail,
  categories,
  isAdmin,
  highlightRef,
  mediaVisible,
  onPlay,
  onSeek,
}: {
  workspaceId: string;
  detail: InspirationItemDetail;
  categories: InspirationCategory[];
  isAdmin: boolean;
  highlightRef: RefObject<HTMLElement | null>;
  mediaVisible: boolean;
  onPlay: () => void;
  onSeek: (seconds: number) => void;
}) {
  const { t } = useT("inspiration");
  if (detail.content_type === "video") {
    return (
      <>
        {!mediaVisible ? (
          <div className="relative mb-4 overflow-hidden rounded-lg">
            <InspirationCover item={detail} />
            <Button type="button" className="absolute inset-0 m-auto size-12 rounded-lg" size="icon" onClick={onPlay} aria-label={t(($) => $.player.play_video)}>
              <Play className="fill-current" aria-hidden="true" />
            </Button>
          </div>
        ) : null}
        <DetailText
          workspaceId={workspaceId}
          detail={detail}
          categories={categories}
          isAdmin={isAdmin}
        />
        <TimelineSection key={detail.item_key} detail={detail} onSeek={onSeek} />
      </>
    );
  }

  const highlightIndex = detail.post?.highlight_paragraph ?? detail.highlight_paragraph ?? 0;
  return (
    <>
      {detail.images?.length ? (
        <div className="mb-4 space-y-3">
          {detail.images.map((variant, index) => (
            <PostImage key={variant} workspaceId={workspaceId} item={detail} variant={variant} index={index} />
          ))}
        </div>
      ) : <InspirationCover item={detail} className="mb-4 rounded-lg" />}
      <DetailText
        workspaceId={workspaceId}
        detail={detail}
        categories={categories}
        isAdmin={isAdmin}
      />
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
    </>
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
        "flex gap-2.5 rounded-lg bg-muted p-3 text-body text-muted-foreground",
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
  const panelRef = useRef<HTMLDivElement | null>(null);
  const undo = useInspirationUndo(workspaceId, {
    onSuccess: () => toast.success(t(($) => $.chat.undone_toast)),
    onError: (error) => toast.error(inspirationErrorMessage(
      error,
      t(($) => $.chat.undo_failed),
      t(($) => $.common.admin_required),
    )),
  });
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
      const action = { label: t(($) => $.common.undo), onClick: () => undo.mutate(operation.operation_id) };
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
        }), { duration: 8000, action });
      } catch {
        toast.warning(t(($) => $.player.categories_refresh_failed), { duration: 8000, action });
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

  useEffect(() => {
    if (!editing) return;
    const frame = requestAnimationFrame(() => {
      panelRef.current?.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled])")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [editing]);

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
          <Button
            ref={editButtonRef}
            type="button"
            size="xs"
            variant="ghost"
            aria-expanded={editing}
            onClick={() => {
              update.reset();
              setDraft(detail.categories);
              setSearch("");
              setEditing(true);
            }}
          >
            <Pencil aria-hidden="true" />
            {t(($) => $.player.edit_categories)}
          </Button>
        ) : null}
      </div>
      {!editing ? (
        <div className="flex flex-wrap gap-1.5">
          <InspirationCategoryTags paths={detail.categories} categories={categories} fullPath />
        </div>
      ) : (
        <div
          ref={panelRef}
          aria-busy={update.isPending}
          className="rounded-lg border border-border bg-background p-2"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            closeEditor();
          }}
        >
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
                : update.isError ? t(($) => $.common.retry) : t(($) => $.player.categories_save)}
            </Button>
          </div>
          {update.isError ? (
            <p role="alert" className="mt-2 flex items-start gap-1.5 text-caption text-destructive">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              {inspirationErrorMessage(update.error, t(($) => $.player.categories_failed), t(($) => $.common.admin_required))}
            </p>
          ) : null}
        </div>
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
  detail,
  onSeek,
}: {
  detail: InspirationItemDetail;
  onSeek: (seconds: number) => void;
}) {
  const { t } = useT("inspiration");
  const [filter, setFilter] = useState<"all" | TimelineSource>("all");
  const lines = useMemo(() => (detail.timeline ?? []).flatMap((line, index) => {
    const text = line.text.trim();
    return text ? [{ ...line, text, source: timelineSource(line.attribute), index }] : [];
  }), [detail.timeline]);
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

  return (
    <section className="mt-5">
      <h3 className="mb-2 text-label font-semibold text-muted-foreground">{t(($) => $.player.timeline)}</h3>
      {lines.length === 0 ? (
        <EmptyNotice
          title={t(($) => $.player.no_timeline_title)}
          description={t(($) => $.player.no_timeline_description)}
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
                      "grid min-h-11 w-full grid-cols-[3.5rem_1fr] items-start gap-3 rounded-md px-2 py-1.5 text-left text-body hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      line.source === "caption" && "border-l-2 border-brand",
                      line.source === "visual" && "border-l-2 border-warning bg-warning/5",
                    )}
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
  const note = detail.submitted_by?.note?.trim();
  return (
    <>
      <h2 className="text-title-sm font-semibold leading-snug tracking-[-0.02em]">{detail.title}</h2>
      <div className="mt-1 flex flex-wrap gap-2 text-caption text-muted-foreground">
        <span>{typeof detail.author === "string" ? detail.author : detail.author.name}</span>
        {detail.published_at ? (
          <time dateTime={detail.published_at}>{new Date(detail.published_at).toLocaleString(i18n.language)}</time>
        ) : null}
      </div>
      {note ? <p className="mt-2 text-body text-muted-foreground">{note}</p> : null}
      <CategorySection
        key={detail.item_key}
        workspaceId={workspaceId}
        detail={detail}
        categories={categories}
        isAdmin={isAdmin}
      />
      {highlight ? (
        <section className="mt-5">
          <h3 className="mb-2 text-label font-semibold text-muted-foreground">{t(($) => $.player.highlight_title)}</h3>
          <p className="rounded-lg bg-brand/10 p-3 text-body font-medium">{highlight}</p>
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
  const unavailable = error instanceof ApiError && [401, 403, 404].includes(error.status);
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
