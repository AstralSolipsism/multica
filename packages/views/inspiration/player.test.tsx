import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import zhHansInspiration from "../locales/zh-Hans/inspiration.json";
import { api, inspirationKeys, type InspirationCard, type InspirationItemDetail } from "@multica/core/api";
import type * as CoreApi from "@multica/core/api";
import {
  InspirationPlayerProvider,
  InspirationPlayerSurface,
  useInspirationPlayer,
} from "./player";

vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreApi>()),
  api: { getBaseUrl: vi.fn(() => "https://api.example.test"), getInspirationItem: vi.fn() },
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

function Opener({ item, autoplay = false }: { item: InspirationCard; autoplay?: boolean }) {
  const { openItem } = useInspirationPlayer();
  return <button onClick={() => openItem(item, { autoplay })}>open</button>;
}

function playerTree(
  item: InspirationCard,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  workspaceId = "ws-1",
  autoplay = false,
) {
  return (
    <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
      <QueryClientProvider client={queryClient}>
        <InspirationPlayerProvider key={workspaceId} workspaceId={workspaceId}>
          <Opener item={item} autoplay={autoplay} />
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
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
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
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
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

  it("continues playback exactly once through fallback", async () => {
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    renderPlayer(card);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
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
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    const first = document.querySelector("video")!;
    fireEvent.loadedMetadata(first);
    expect(first.currentTime).toBe(12);

    const mountedClip: InspirationCard = {
      ...card,
      slice: { start_seconds: 30, end_seconds: 40, preferred_media: "video" },
    };
    view.rerender(playerTree(mountedClip));
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    const replacement = document.querySelector("video")!;
    fireEvent.loadedMetadata(replacement);

    expect(replacement).not.toBe(first);
    expect(replacement.currentTime).toBe(30);
  });

  it("keeps the source and playback controls when replaying a cloned card at the same anchor", async () => {
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(playerTree(card, queryClient));
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    const video = document.querySelector("video")!;
    const source = video.getAttribute("src");
    expect(source).toContain("media/video");
    await user.click(screen.getByRole("button", { name: "关闭详情" }));

    const cloned = { ...card, slice: { ...card.slice! } };
    view.rerender(playerTree(cloned, queryClient, "ws-1", true));
    await user.click(screen.getByRole("button", { name: "open" }));

    expect(document.querySelector("video")).toBe(video);
    expect(video.getAttribute("src")).toBe(source);
    expect(play).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole("button", { name: "关闭详情" }));
    await user.click(screen.getByRole("button", { name: "暂停" }));
    expect(video.pause).toHaveBeenCalled();
  });

  it("uses the mounted clip for real drawer playback without mutating cached detail", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const mountedClip: InspirationCard = {
      ...card,
      slice: { start_seconds: 30, end_seconds: 40, preferred_media: "video" },
    };
    render(playerTree(mountedClip, queryClient));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    const video = document.querySelector("video")!;
    fireEvent.loadedMetadata(video);

    expect(video.currentTime).toBe(30);
    expect(queryClient.getQueryData(inspirationKeys.item("ws-1", "douyin", "one"))).toBe(detail);
    expect(detail.slice).toEqual({ start_seconds: 12, end_seconds: 24, preferred_media: "video" });
  });

  it("keeps the mounted paragraph anchor after fetching and when the anchor changes", async () => {
    const original: InspirationItemDetail = {
      ...detail,
      item_key: "xhs:post",
      content_type: "post",
      slice: null,
      post: { highlight_paragraph: 1, page_count: 2, aspect_ratio: "3:4" },
      paragraphs: ["first", "second"],
    };
    vi.mocked(api.getInspirationItem).mockResolvedValue(original);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const mounted = { ...original, post: { ...original.post!, highlight_paragraph: 0 } };
    const view = render(playerTree(mounted, queryClient));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "open" }));

    expect(await screen.findByText("first")).toHaveProperty("tagName", "MARK");
    expect(screen.getByText("second").tagName).toBe("P");
    expect(original.post?.highlight_paragraph).toBe(1);
    expect(queryClient.getQueryData(inspirationKeys.item("ws-1", "douyin", "one"))).toBe(original);

    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    view.rerender(playerTree({ ...mounted, post: { ...mounted.post, highlight_paragraph: 1 } }, queryClient));
    await user.click(screen.getByRole("button", { name: "open" }));
    expect(await screen.findByText("second")).toHaveProperty("tagName", "MARK");
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "center" }));
  });

  it("restores retryable playback when the current play request rejects", async () => {
    vi.mocked(HTMLMediaElement.prototype.play)
      .mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"))
      .mockResolvedValueOnce();
    renderPlayer(card);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    fireEvent.loadedMetadata(document.querySelector("video")!);
    await user.click(screen.getByRole("button", { name: "关闭详情" }));

    const resume = await screen.findByRole("button", { name: "继续播放" });
    await user.click(resume);
    expect(screen.getByRole("button", { name: "暂停" })).toBeInTheDocument();
  });

  it("ignores the original source play rejection while fallback is loading", async () => {
    const originalSource = Promise.withResolvers<void>();
    vi.mocked(HTMLMediaElement.prototype.play)
      .mockImplementationOnce(() => originalSource.promise)
      .mockResolvedValueOnce();
    renderPlayer(card);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    const video = document.querySelector("video")!;
    fireEvent.error(video);
    originalSource.reject(new DOMException("old source failed", "NotSupportedError"));
    await Promise.resolve();
    await waitFor(() => expect(new URL(video.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.loadedMetadata(video);
    await user.click(screen.getByRole("button", { name: "关闭详情" }));

    expect(vi.mocked(HTMLMediaElement.prototype.play)).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "暂停" })).toBeInTheDocument();
  });

  it("ignores a stale source play rejection after switching clips", async () => {
    const oldSource = Promise.withResolvers<void>();
    vi.mocked(HTMLMediaElement.prototype.play)
      .mockImplementationOnce(() => oldSource.promise)
      .mockResolvedValueOnce();
    const mountedClip = { ...card, slice: { start_seconds: 30, end_seconds: 40, preferred_media: "video" as const } };
    const view = renderPlayer(card);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));

    view.rerender(playerTree(mountedClip));
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    oldSource.reject(new DOMException("old source failed", "NotSupportedError"));
    await user.click(screen.getByRole("button", { name: "关闭详情" }));

    expect(screen.getByRole("button", { name: "暂停" })).toBeInTheDocument();
  });

  it("stops and detaches media when its workspace provider unmounts", async () => {
    const pendingPlay = Promise.withResolvers<void>();
    vi.mocked(HTMLMediaElement.prototype.play).mockImplementation(() => pendingPlay.promise);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(playerTree(card, queryClient, "ws-a"));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    const video = document.querySelector("video")!;
    fireEvent.loadedMetadata(video);

    view.rerender(playerTree(card, queryClient, "ws-b"));

    expect(video.pause).toHaveBeenCalled();
    expect(video.load).toHaveBeenCalled();
    expect(video).not.toHaveAttribute("src");
    expect(document.querySelector("video")).toBeNull();
    expect(screen.queryByRole("region", { name: "正在播放" })).not.toBeInTheDocument();
    pendingPlay.reject(new DOMException("old workspace stopped", "AbortError"));
    await Promise.resolve();
    expect(screen.queryByRole("region", { name: "正在播放" })).not.toBeInTheDocument();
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
