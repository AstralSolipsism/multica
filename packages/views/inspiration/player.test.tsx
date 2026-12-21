import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import zhHansInspiration from "../locales/zh-Hans/inspiration.json";
import { api, type InspirationCard, type InspirationItemDetail } from "@multica/core/api";
import type * as CoreApi from "@multica/core/api";
import {
  InspirationPlayerProvider,
  InspirationPlayerSurface,
  useInspirationPlayer,
} from "./player";

vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreApi>()),
  api: { getInspirationItem: vi.fn() },
}));

const card: InspirationCard = {
  item_key: "douyin:one",
  title: "A real item",
  platform: "douyin",
  platform_item_id: "one",
  duration_seconds: 90,
  content_type: "video",
  submitted_by: null,
  has_cover: false,
  highlight: "Useful moment",
  category: null,
  categories: [],
  concepts: [],
  slice: { start_seconds: 12, end_seconds: 24, preferred_media: "video" },
  post: null,
};

const detail: InspirationItemDetail = {
  ...card,
  url: "https://example.com/item",
  author: "Author",
  published_at: null,
  description: "Description",
  summary: "Summary",
  timeline: [],
};

function Opener({ item }: { item: InspirationCard }) {
  const { openItem } = useInspirationPlayer();
  return <button onClick={() => openItem(item, { autoplay: item.content_type === "video" })}>open</button>;
}

function playerTree(item: InspirationCard) {
  return (
    <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <InspirationPlayerProvider workspaceId="ws-1">
          <Opener item={item} />
          <InspirationPlayerSurface />
        </InspirationPlayerProvider>
      </QueryClientProvider>
    </I18nProvider>
  );
}

function renderPlayer(item: InspirationCard) {
  return render(playerTree(item));
}

beforeEach(() => {
  vi.mocked(api.getInspirationItem).mockResolvedValue(detail);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("InspirationPlayerSurface", () => {
  it("retries media through the direct stream once and survives closing the drawer", async () => {
    const user = userEvent.setup();
    renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "open" }));
    await screen.findByRole("dialog");
    const video = document.querySelector("video") as HTMLVideoElement;

    fireEvent.error(video);
    await waitFor(() => expect(new URL(video.src).searchParams.get("fallback")).toBe("1"));
    expect(new URL(video.src).searchParams.get("workspace_id")).toBe("ws-1");
    fireEvent.error(video);
    expect(await screen.findByRole("alert")).toHaveTextContent("媒体加载失败");
    expect(video.src.split("fallback=1")).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "关闭详情" }));
    expect(screen.getByRole("region", { name: "正在播放" })).toBeInTheDocument();
    expect(document.querySelector("video")).toBe(video);
  });

  it("continues playback exactly once through fallback after the original play rejects", async () => {
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    play.mockRejectedValueOnce(new DOMException("media unavailable", "NotSupportedError"));
    renderPlayer(card);
    await userEvent.setup().click(screen.getByRole("button", { name: "open" }));
    const video = document.querySelector("video")!;
    expect(play).toHaveBeenCalledTimes(1);

    fireEvent.error(video);
    await waitFor(() => expect(new URL(video.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.loadedMetadata(video);

    expect(video.currentTime).toBe(12);
    expect(play).toHaveBeenCalledTimes(2);
  });

  it("remounts and repositions the same item at a different clip anchor", async () => {
    const user = userEvent.setup();
    const view = renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "open" }));
    const first = document.querySelector("video")!;
    fireEvent.loadedMetadata(first);
    expect(first.currentTime).toBe(12);

    const mountedClip: InspirationCard = {
      ...card,
      slice: { start_seconds: 30, end_seconds: 40, preferred_media: "video" },
    };
    view.rerender(playerTree(mountedClip));
    await user.click(screen.getByRole("button", { name: "open" }));
    const replacement = document.querySelector("video")!;
    fireEvent.loadedMetadata(replacement);

    expect(replacement).not.toBe(first);
    expect(replacement.currentTime).toBe(30);
  });

  it("scrolls to the API's zero-based highlight paragraph", async () => {
    const post: InspirationItemDetail = {
      ...detail,
      item_key: "xhs:post",
      content_type: "post",
      slice: null,
      post: {
        highlight_paragraph: 1,
        page_count: 2,
        aspect_ratio: "3:4",
      },
      paragraphs: ["paragraph zero", "paragraph one", "paragraph two"],
    };
    vi.mocked(api.getInspirationItem).mockResolvedValue(post);
    const user = userEvent.setup();
    renderPlayer(post);
    await user.click(screen.getByRole("button", { name: "open" }));

    const highlight = await screen.findByText("paragraph one");
    expect(highlight.tagName).toBe("MARK");
    expect(highlight).toHaveAttribute("data-highlight-paragraph", "1");
    expect(screen.getByText("paragraph zero").tagName).toBe("P");
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "center" }));
  });
});
