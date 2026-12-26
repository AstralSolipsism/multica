// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { InspirationCard } from "@multica/core/api";
import { inspirationItemAtAnchor } from "./format";

const video: InspirationCard = {
  item_key: "bili:1",
  title: "视频",
  platform: "bili",
  platform_item_id: "1",
  duration_seconds: 90,
  content_type: "video",
  submitted_by: null,
  has_cover: true,
  highlight: "重点",
  category: null,
  categories: [],
  purposes: [],
  concepts: [],
  slice: { start_seconds: 0, end_seconds: 45, preferred_media: "video" },
  post: null,
};

describe("inspirationItemAtAnchor", () => {
  it.each([
    "bili:1@1250-2750",
    "bili:1@1250-2750:L2-4",
  ])("applies millisecond transcript anchor %s without mutating the card", (anchor) => {
    const item = { ...video, anchor };

    expect(inspirationItemAtAnchor(item)).toMatchObject({
      slice: { start_seconds: 1.25, end_seconds: 2.75, preferred_media: "video" },
    });
    expect(item.slice).toMatchObject({ start_seconds: 0, end_seconds: 45 });
  });

  it.each([
    "bili:1@12500-12500",
    "bili:1@12500-12500:L13-27",
  ])("plays an equal-time transcript anchor from its shared start %s", (anchor) => {
    expect(inspirationItemAtAnchor({ ...video, anchor })).toMatchObject({
      slice: { start_seconds: 12.5, end_seconds: 90, preferred_media: "video" },
    });
  });

  it.each([90_000, 95_000])("keeps the default range when an equal-time anchor reaches the clip end at %dms", (timeMs) => {
    const item = { ...video, anchor: `bili:1@${timeMs}-${timeMs}` };
    expect(inspirationItemAtAnchor(item)).toBe(item);
  });

  it("keeps the default video range for a reversed anchor", () => {
    const item = { ...video, anchor: "bili:1@17500-12500" };
    expect(inspirationItemAtAnchor(item)).toBe(item);
  });

  it("keeps the default video range for a summary anchor", () => {
    const item = { ...video, anchor: "bili:1@summary" };
    expect(inspirationItemAtAnchor(item)).toBe(item);
  });

  it("applies a zero-based post paragraph anchor without mutating the card", () => {
    const item: InspirationCard = {
      ...video,
      item_key: "xhs:1",
      content_type: "post",
      slice: null,
      post: { highlight_paragraph: 0, page_count: 3, aspect_ratio: "3:4" },
      anchor: "xhs:1#p2",
    };

    expect(inspirationItemAtAnchor(item)).toMatchObject({
      post: { highlight_paragraph: 2, page_count: 3 },
    });
    expect(item.post?.highlight_paragraph).toBe(0);
  });
});
