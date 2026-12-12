"use client";

import { useCallback, useState } from "react";
import type { RefObject } from "react";
import { Download, ImageIcon, Link as LinkIcon, Loader2, Maximize2, Trash2 } from "@multica/ui/icons";
import { DeferredTooltip } from "../common/deferred-tooltip";
import { useT } from "../i18n";

export function useLabrastroImageState(src: string, uploading: boolean) {
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const loaded = !!src && loadedSrc === src;
  const failed = !uploading && (!src || failedSrc === src);
  const imgRef = useCallback((img: HTMLImageElement | null) => {
    if (!img?.complete || !src || uploading) return;
    if (img.naturalWidth > 0) {
      setLoadedSrc(src);
      setFailedSrc((prev) => (prev === src ? null : prev));
    } else {
      setFailedSrc(src);
    }
  }, [src, uploading]);
  const onLoad = useCallback(() => {
    setLoadedSrc(src);
    setFailedSrc((prev) => (prev === src ? null : prev));
  }, [src]);
  const onError = useCallback(() => setFailedSrc(src), [src]);
  return { failed, loaded, imgRef, onLoad, onError };
}

export function LabrastroImageToolbar({
  toolbarRef,
  src,
  failed,
  editable,
  downloading,
  onView,
  onDownload,
  onCopyLink,
  onDelete,
}: {
  toolbarRef: RefObject<HTMLSpanElement | null>;
  src: string;
  failed: boolean;
  editable: boolean;
  downloading: boolean;
  onView: () => void;
  onDownload: () => void;
  onCopyLink: () => void;
  onDelete?: () => void;
}) {
  const { t } = useT("editor");
  const showActions = !failed && Boolean(src);
  const showDelete = Boolean(editable && onDelete);
  if (!showActions && !showDelete) return null;
  return (
    <span
      ref={toolbarRef}
      className="image-toolbar"
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      {showActions && (
        <>
          <DeferredTooltip
            content={t(($) => $.image.view)}
            trigger={<button type="button" onClick={onView} aria-label={t(($) => $.image.view)}><Maximize2 className="size-3.5" /></button>}
          />
          <DeferredTooltip
            content={t(($) => $.image.download)}
            trigger={
              <button type="button" onClick={onDownload} disabled={downloading} aria-busy={downloading} aria-label={t(($) => $.image.download)}>
                {downloading ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> : <Download className="size-3.5" />}
              </button>
            }
          />
          <DeferredTooltip
            content={t(($) => $.image.copy_link)}
            trigger={<button type="button" onClick={onCopyLink} aria-label={t(($) => $.image.copy_link)}><LinkIcon className="size-3.5" /></button>}
          />
        </>
      )}
      {showDelete && (
        <DeferredTooltip
          content={t(($) => $.image.delete)}
          trigger={<button type="button" onClick={onDelete} aria-label={t(($) => $.image.delete)}><Trash2 className="size-3.5" /></button>}
        />
      )}
    </span>
  );
}

export function LabrastroImageError({ label }: { label: string }) {
  return (
    <span className="image-error-fallback">
      <ImageIcon className="size-3.5 shrink-0" aria-hidden="true" />
      {label && <span className="image-error-label">{label}</span>}
    </span>
  );
}
