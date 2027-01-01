"use client";

import { useEffect, useState } from "react";
import { api, inspirationMediaUrl, type InspirationCard } from "@multica/core/api";
import { useCurrentWorkspace } from "@multica/core/paths";
import { HardDrive, ImageIcon } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";

const postRatios = {
  "16:9": "16 / 9",
  "3:4": "3 / 4",
  "1:1": "1 / 1",
  "4:5": "4 / 5",
} as const;

export function useInspirationImageSource(
  item: InspirationCard,
  variant: string,
  workspaceId?: string,
  retryKey?: number,
) {
  const original = inspirationMediaUrl(api.getBaseUrl(), item.platform, item.platform_item_id, variant, false, workspaceId);
  const fallback = inspirationMediaUrl(api.getBaseUrl(), item.platform, item.platform_item_id, variant, true, workspaceId);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  useEffect(() => setFailedSrc(null), [item, original, fallback, retryKey]);
  const failed = failedSrc === fallback;
  const src = failedSrc === original || failed ? fallback : original;
  return {
    src,
    failed,
    onError: () => setFailedSrc(src),
  };
}

export function InspirationCover({
  item,
  className,
  sizes,
  retryKey,
}: {
  item: InspirationCard;
  className?: string;
  sizes?: string;
  retryKey?: number;
}) {
  const { t } = useT("inspiration");
  const workspaceId = useCurrentWorkspace()?.id;
  const image = useInspirationImageSource(item, "cover", workspaceId, retryKey);
  const showImage = item.has_cover && !image.failed;
  const aspectRatio = item.content_type === "post"
    ? postRatios[item.post?.aspect_ratio ?? "3:4"]
    : postRatios["16:9"];
  const coverText = item.post?.cover_text;
  const tagline = item.post?.tagline;

  return (
    <div
      className={cn("relative overflow-hidden bg-muted text-muted-foreground", className)}
      style={{ aspectRatio }}
    >
      {showImage ? (
        <img
          className="absolute inset-0 size-full object-cover"
          src={image.src}
          sizes={sizes}
          alt=""
          loading="lazy"
          decoding="async"
          onError={image.onError}
        />
      ) : (
        <div className="absolute inset-0 grid place-content-center justify-items-center gap-2 p-4 text-center">
          {coverText || tagline ? (
            <>
              <span className="text-title-sm font-medium leading-snug text-balance text-foreground">{coverText || tagline}</span>
              {coverText && tagline ? <span className="text-caption leading-relaxed text-pretty">{tagline}</span> : null}
            </>
          ) : (
            <>
              <ImageIcon className="size-7 stroke-[1.4]" aria-hidden="true" />
              <span className="text-caption">{t(($) => $.common.no_cover)}</span>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function PlatformBadge({ platform, className }: { platform: string; className: string }) {
  const { t } = useT("inspiration");
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-caption", className)}>
      {platform === "local" ? <><HardDrive className="size-3.5" aria-hidden />{t(($) => $.common.local)}</> : platform}
    </span>
  );
}

export function PostImage({
  workspaceId,
  item,
  variant,
  alt,
  className,
}: {
  workspaceId: string;
  item: InspirationCard;
  variant: string;
  alt: string;
  className?: string;
}) {
  const image = useInspirationImageSource(item, variant, workspaceId);
  const { t } = useT("inspiration");
  if (image.failed) {
    return (
      <span className={cn("grid aspect-video w-full place-content-center justify-items-center gap-2 rounded-lg border border-border bg-muted p-4 text-muted-foreground", className)}>
        <ImageIcon className="size-7 stroke-[1.4]" aria-hidden="true" />
        <span className="text-caption">{t(($) => $.common.no_cover)}</span>
      </span>
    );
  }
  return (
    <img
      className={cn("w-full rounded-lg border border-border bg-muted", className)}
      src={image.src}
      alt={alt}
      loading="lazy"
      decoding="async"
      onError={image.onError}
    />
  );
}
