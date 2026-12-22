import type { InspirationCard } from "@multica/core/api";

export function sameItemAnchor(left: InspirationCard | null, right: InspirationCard | null): boolean {
  if (!left || !right || left.item_key !== right.item_key) return false;
  if (right.content_type === "video") {
    return left.slice?.start_seconds === right.slice?.start_seconds &&
      left.slice?.end_seconds === right.slice?.end_seconds &&
      left.slice?.preferred_media === right.slice?.preferred_media;
  }
  return left.post?.highlight_paragraph === right.post?.highlight_paragraph;
}

function anchorNumber(value: string): number | null {
  if (!value) return null;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function inspirationItemAtAnchor(item: InspirationCard): InspirationCard {
  const anchor = item.anchor;
  if (!anchor) return item;
  if (item.content_type === "post") {
    const prefix = `${item.item_key}#p`;
    if (!item.post || !anchor.startsWith(prefix)) return item;
    const paragraph = anchorNumber(anchor.slice(prefix.length));
    return paragraph === null ? item : {
      ...item,
      post: { ...item.post, highlight_paragraph: paragraph },
    };
  }

  const prefix = `${item.item_key}@`;
  if (!item.slice || !anchor.startsWith(prefix)) return item;
  const timingAndLines = anchor.slice(prefix.length);
  const lineOffset = timingAndLines.indexOf(":L");
  const timing = lineOffset === -1 ? timingAndLines : timingAndLines.slice(0, lineOffset);
  const separator = timing.indexOf("-");
  if (separator === -1) return item;
  const startMs = anchorNumber(timing.slice(0, separator));
  const endMs = anchorNumber(timing.slice(separator + 1));
  if (startMs === null || endMs === null || endMs < startMs) return item;
  const startSeconds = startMs / 1000;
  const endSeconds = endMs === startMs
    ? Math.max(item.duration_seconds, item.slice.end_seconds)
    : endMs / 1000;
  if (endSeconds <= startSeconds) return item;
  return {
    ...item,
    slice: { ...item.slice, start_seconds: startSeconds, end_seconds: endSeconds },
  };
}

export function formatInspirationDuration(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
