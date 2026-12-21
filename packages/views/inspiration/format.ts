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

export function formatInspirationDuration(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
