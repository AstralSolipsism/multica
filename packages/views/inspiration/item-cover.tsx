"use client";

import { useState } from "react";
import { api, inspirationMediaUrl, type InspirationCard } from "@multica/core/api";
import { useCurrentWorkspace } from "@multica/core/paths";
import { ImageIcon } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";

const postRatios = {
  "16:9": "16 / 9",
  "3:4": "3 / 4",
  "1:1": "1 / 1",
  "4:5": "4 / 5",
} as const;

export function InspirationCover({
  item,
  className,
  sizes,
}: {
  item: InspirationCard;
  className?: string;
  sizes?: string;
}) {
  const { t } = useT("inspiration");
  const workspaceId = useCurrentWorkspace()?.id;
  const src = inspirationMediaUrl(api.getBaseUrl(), item.platform, item.platform_item_id, "cover", false, workspaceId);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImage = item.has_cover && failedSrc !== src;
  const aspectRatio = item.content_type === "post"
    ? postRatios[item.post?.aspect_ratio ?? "3:4"]
    : postRatios["16:9"];

  return (
    <div
      className={cn("relative overflow-hidden bg-muted text-muted-foreground", className)}
      style={{ aspectRatio }}
    >
      {showImage ? (
        <img
          className="absolute inset-0 size-full object-cover"
          src={src}
          sizes={sizes}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailedSrc(src)}
        />
      ) : (
        <div className="absolute inset-0 grid place-content-center justify-items-center gap-2 p-4 text-center">
          <ImageIcon className="size-7 stroke-[1.4]" aria-hidden="true" />
          <span className="text-caption">{t(($) => $.common.no_cover)}</span>
        </div>
      )}
    </div>
  );
}
