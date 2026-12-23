import type { InspirationCard } from "@multica/core/api";

export interface InspirationSampleAnchor {
  start_seconds?: number | null;
  end_seconds?: number | null;
  preferred_media?: "audio" | "video" | null;
  highlight_paragraph?: number | null;
}

export function anchoredSampleItem(item: InspirationCard, sample: InspirationSampleAnchor): InspirationCard {
  if (item.content_type === "video") {
    return {
      ...item,
      slice: {
        start_seconds: sample.start_seconds ?? item.slice?.start_seconds ?? 0,
        end_seconds: sample.end_seconds ?? item.slice?.end_seconds ?? item.duration_seconds,
        preferred_media: sample.preferred_media ?? item.slice?.preferred_media ?? "video",
      },
    };
  }
  if (item.post) {
    return {
      ...item,
      post: {
        ...item.post,
        highlight_paragraph: sample.highlight_paragraph ?? item.post.highlight_paragraph,
      },
    };
  }
  return item;
}
