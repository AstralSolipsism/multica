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
import { useQuery } from "@tanstack/react-query";
import {
  ApiError,
  api,
  clientErrorMessage,
  inspirationKeys,
  inspirationMediaUrl,
  type InspirationCard,
  type InspirationItemDetail,
} from "@multica/core/api";
import { Button } from "@multica/ui/components/ui/button";
import { ExternalLink, Loader2, Pause, Play, RotateCcw, X } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { InspirationCover } from "./item-cover";
import { formatInspirationDuration, sameItemAnchor } from "./format";
import type { InspirationPlayerContextValue } from "./types";

interface InternalPlayerValue {
  workspaceId: string;
  mediaRef: RefObject<HTMLMediaElement | null>;
  playRequestRef: RefObject<number>;
  setIsPlaying: (playing: boolean) => void;
  playMedia: (media: HTMLMediaElement) => void;
}

const PlayerContext = createContext<InspirationPlayerContextValue | null>(null);
const InternalPlayerContext = createContext<InternalPlayerValue | null>(null);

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
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const playRequestRef = useRef(0);
  const activeMediaKey = mediaKey(activeItem);

  const play = useCallback((item: InspirationCard) => {
    if (item.content_type !== "video" || !item.slice) return;
    setActiveItem(item);
    setIsPlaying(true);
  }, []);
  const openItem = useCallback((item: InspirationCard, options?: { autoplay?: boolean }) => {
    setDrawerItem(item);
    if (options?.autoplay) play(item);
  }, [play]);
  const closeItem = useCallback(() => setDrawerItem(null), []);
  const stop = useCallback(() => {
    mediaRef.current?.pause();
    mediaRef.current = null;
    setActiveItem(null);
    setIsPlaying(false);
  }, []);
  const togglePlayback = useCallback(() => {
    if (!activeItem) return;
    setIsPlaying((playing) => !playing);
  }, [activeItem]);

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
    playRequestRef.current += 1;
    const media = mediaRef.current;
    const slice = activeItem?.slice;
    if (!media || !slice) return;
    if (!isPlaying) {
      media.pause();
      return;
    }
    if (media.readyState >= HTMLMediaElement.HAVE_METADATA) {
      if (media.ended || media.currentTime < slice.start_seconds || media.currentTime >= slice.end_seconds) {
        media.currentTime = slice.start_seconds;
      }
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
    setIsPlaying,
    playMedia,
  }), [workspaceId, playMedia]);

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

export function InspirationPlayerSurface() {
  const { t } = useT("inspiration");
  const {
    workspaceId,
    activeItem,
    drawerItem,
    isPlaying,
    mediaRef,
    playRequestRef,
    setIsPlaying,
    playMedia,
    play,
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
      <div className="pointer-events-none fixed inset-y-4 right-4 z-40 w-[min(28rem,calc(100vw-2rem))] max-sm:inset-y-2 max-sm:right-2 max-sm:w-[calc(100vw-1rem)]">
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
                {detail?.url ? (
                  <a
                    className="ml-auto grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    href={detail.url}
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
              setIsPlaying={setIsPlaying}
              playMedia={playMedia}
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
                    detail={detail}
                    highlightRef={highlightRef}
                    mediaVisible={drawerIsActive}
                    onPlay={() => play(detail)}
                  />
                ) : null}
              </div>
          ) : null}
        </aside>
      </div>

      {activeItem && !drawerIsActive ? (
        <div className="pointer-events-auto fixed bottom-4 left-1/2 z-40 flex w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-3 rounded-xl bg-foreground p-2 text-background shadow-floating" role="region" aria-label={t(($) => $.player.playing_region)}>
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-background"
            onClick={() => openItem(activeItem)}
            aria-label={t(($) => $.player.open_playing, { title: activeItem.title })}
          >
            <InspirationCover item={activeItem} className="w-14 shrink-0 rounded-md" sizes="56px" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body font-medium">{activeItem.title}</span>
              {activeItem.slice ? <span className="text-caption opacity-75">{t(($) => $.player.clip_range, { start: formatInspirationDuration(activeItem.slice.start_seconds), end: formatInspirationDuration(activeItem.slice.end_seconds) })}</span> : null}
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
  setIsPlaying,
  playMedia,
}: {
  workspaceId: string;
  item: InspirationCard;
  visible: boolean;
  isPlaying: boolean;
  mediaRef: RefObject<HTMLMediaElement | null>;
  playRequestRef: RefObject<number>;
  setIsPlaying: (playing: boolean) => void;
  playMedia: (media: HTMLMediaElement) => void;
}) {
  const { t } = useT("inspiration");
  const [fallback, setFallback] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const switchingSource = useRef(false);
  const slice = item.slice;
  if (!slice) return null;
  const variant = slice.preferred_media;
  const src = inspirationMediaUrl(api.getBaseUrl(), item.platform, item.platform_item_id, variant, fallback, workspaceId);
  const startAtSlice = (media: HTMLMediaElement) => {
    if (media.ended || media.currentTime < slice.start_seconds || media.currentTime >= slice.end_seconds) {
      media.currentTime = slice.start_seconds;
    }
  };

  const mediaHandlers = {
    onLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => {
      startAtSlice(event.currentTarget);
      switchingSource.current = false;
      if (isPlaying) playMedia(event.currentTarget);
    },
    onPlay: () => setIsPlaying(true),
    onPause: () => {
      if (!switchingSource.current) setIsPlaying(false);
    },
    onTimeUpdate: (event: SyntheticEvent<HTMLMediaElement>) => {
      if (event.currentTarget.currentTime >= slice.end_seconds) {
        event.currentTarget.pause();
        event.currentTarget.currentTime = slice.end_seconds;
        setIsPlaying(false);
      }
    },
    onError: () => {
      if (!fallback) {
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
        <span>{t(($) => $.player.play_from_to, { start: formatInspirationDuration(slice.start_seconds), end: formatInspirationDuration(slice.end_seconds) })}</span>
        <span>{variant === "audio" ? t(($) => $.player.audio_clip) : t(($) => $.common.video_clip)}</span>
      </div>
      {mediaError ? <p className="mt-2 text-caption text-destructive" role="alert">{t(($) => $.player.media_failed)}</p> : null}
    </div>
  );
}

function DetailBody({
  detail,
  highlightRef,
  mediaVisible,
  onPlay,
}: {
  detail: InspirationItemDetail;
  highlightRef: RefObject<HTMLElement | null>;
  mediaVisible: boolean;
  onPlay: () => void;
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
        <DetailText detail={detail} />
        {detail.timeline?.length ? (
          <section className="mt-5">
            <h3 className="mb-2 text-label font-semibold text-muted-foreground">{t(($) => $.player.timeline)}</h3>
            <ol className="space-y-2">
              {detail.timeline.map((line, index) => (
                <li key={`${line.start_seconds}-${index}`} className="grid grid-cols-[3.5rem_1fr] gap-3 text-body">
                  <span className="tabular-nums text-muted-foreground">{formatInspirationDuration(line.start_seconds)}</span>
                  <span>{line.text}</span>
                </li>
              ))}
            </ol>
          </section>
        ) : null}
      </>
    );
  }

  const highlightIndex = detail.post?.highlight_paragraph ?? detail.highlight_paragraph ?? 0;
  return (
    <>
      <InspirationCover item={detail} className="mb-4 rounded-lg" />
      <DetailText detail={detail} />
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

function DetailText({ detail }: { detail: InspirationItemDetail }) {
  const { t } = useT("inspiration");
  return (
    <>
      <h2 className="text-title-sm font-semibold leading-snug tracking-[-0.02em]">{detail.title}</h2>
      <div className="mt-1 flex flex-wrap gap-2 text-caption text-muted-foreground">
        <span>{typeof detail.author === "string" ? detail.author : detail.author.name}</span>
        {detail.published_at ? <time dateTime={detail.published_at}>{detail.published_at}</time> : null}
      </div>
      <section className="mt-5">
        <h3 className="mb-2 text-label font-semibold text-muted-foreground">{t(($) => $.player.highlight_title)}</h3>
        <p className="rounded-lg bg-brand/10 p-3 text-body font-medium">{detail.highlight}</p>
      </section>
      {detail.summary ? <p className="mt-4 text-body leading-6 text-muted-foreground">{detail.summary}</p> : null}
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
          : clientErrorMessage(error) ?? t(($) => $.player.details_failed_description)}
      </p>
      {!unavailable ? <Button type="button" variant="outline" onClick={retry}><RotateCcw aria-hidden="true" />{t(($) => $.common.reload)}</Button> : null}
    </div>
  );
}
