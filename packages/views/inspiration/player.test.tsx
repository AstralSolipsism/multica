import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { createChatStore, registerChatStore } from "@multica/core/chat";
import { I18nProvider } from "@multica/core/i18n/react";
import contract from "../../core/api/__fixtures__/inspiration-contract.v1.json";
import zhHansInspiration from "../locales/zh-Hans/inspiration.json";
import {
  api,
  ApiError,
  InspirationCommentRefreshSchema,
  InspirationCommentJobSchema,
  InspirationCardSchema,
  InspirationItemDetailSchema,
  inspirationKeys,
  type InspirationCard,
  type InspirationCategory,
  type InspirationItemDetail,
  type InspirationManagementAgent,
} from "@multica/core/api";
import type * as CoreApi from "@multica/core/api";
import {
  InspirationPlayerProvider,
  InspirationPlayerSurface,
  useInspirationPlayer,
} from "./player";
import { InspirationChat } from "./inspiration-chat";

vi.mock("../common/use-viewing-timezone", () => ({ useViewingTimezone: () => "Asia/Shanghai" }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("../chat/components/chat-input", () => ({ ChatInput: () => null }));
vi.mock("../chat/components/chat-window-messages", () => ({
  ChatWindowMessages: ({ renderContent }: {
    renderContent?: (content: string, renderDefault: (value: string) => ReactNode) => ReactNode;
  }) => <div>{renderContent?.("```kb-card\n{\"item_key\":\"douyin:one\"}\n```", (value) => value)}</div>,
}));

const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreApi>()),
  api: {
    getBaseUrl: vi.fn(() => "https://api.example.test"),
    getInspirationItem: vi.fn(),
    refreshInspirationComments: vi.fn(),
    getInspirationCommentJob: vi.fn(),
    updateInspirationItemCategories: vi.fn(),
    updateInspirationItemPurposes: vi.fn(),
    undoInspirationOperation: vi.fn(),
  },
}));

const card: InspirationCard = InspirationCardSchema.parse({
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
});

const detail: InspirationItemDetail = InspirationItemDetailSchema.parse({
  ...card,
  url: "https://example.com/item",
  author: "Author",
  published_at: null,
  description: "Description",
  summary: "Summary",
  timeline: [],
});

const categoryOptions: InspirationCategory[] = [
  { id: "design", path: "设计", parent: null, hue: 330 },
  { id: "layout", path: "设计/构图", parent: "design", hue: 257 },
  { id: "travel", path: "旅行", parent: null, hue: 200 },
];
const categorizedDetail: InspirationItemDetail = {
  ...detail,
  category: "设计/构图",
  categories: ["设计/构图"],
};

function Opener({ item, autoplay, list }: { item: InspirationCard; autoplay: boolean; list?: InspirationCard[] }) {
  const { openItem, play } = useInspirationPlayer();
  return (
    <>
      <button onClick={() => openItem(item, { autoplay, list })}>open</button>
      <button onClick={() => openItem(item, { autoplay, wiki: true })}>wiki</button>
      <button onClick={() => play(item)}>play</button>
      <button onClick={() => play(item, { preview: true })}>preview</button>
    </>
  );
}

function playerTree(
  item: InspirationCard,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  workspaceId = "ws-1",
  autoplay = false,
  { categories = [], isAdmin = false, list }: { categories?: InspirationCategory[]; isAdmin?: boolean; list?: InspirationCard[] } = {},
) {
  return (
    <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
      <QueryClientProvider client={queryClient}>
        <InspirationPlayerProvider key={workspaceId} workspaceId={workspaceId}>
          <Opener item={item} autoplay={autoplay} list={list} />
          <InspirationPlayerSurface categories={categories} isAdmin={isAdmin} />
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
  vi.mocked(api.updateInspirationItemCategories).mockResolvedValue({ operation_id: "op-categories" });
  vi.mocked(api.undoInspirationOperation).mockResolvedValue({ operation_id: "op-categories", undone: true });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Inspiration video comments", () => {
  const ready = InspirationItemDetailSchema.parse(contract.comments_ready);
  const snapshot = ready.comments!;
  const pending = InspirationItemDetailSchema.parse(contract.comments_refresh_pending);
  const failed = InspirationItemDetailSchema.parse(contract.comments_failed_snapshot_kept);
  const initial = InspirationItemDetailSchema.parse(contract.comments_not_fetched);
  const conflict = new ApiError("busy", 409, "", contract.comments_refresh_busy);

  function open(item: InspirationItemDetail) {
    vi.mocked(api.getInspirationItem).mockResolvedValue(item);
    renderPlayer(item);
    fireEvent.click(screen.getByText("open"));
  }

  async function tick(ms: number) {
    await act(() => vi.advanceTimersByTimeAsync(ms));
  }

  afterEach(() => { vi.useRealTimers(); });

  it.each([
    { item: contract.comments_empty, role: "status", text: "暂无高价值评论", action: "重新检查" },
    { item: contract.comments_disabled, role: "status", text: "评论采集尚未启用", action: null },
    {
      item: { ...initial, comments: { ...initial.comments, status: "failed", error: contract.comments_job_failed.error } },
      role: "alert", text: "获取评论失败 · 评论服务额度不足", action: "重试",
    },
  ])("shows the $item.comments.status strip in the empty comments tab", async ({ item, role, text, action }) => {
    open(InspirationItemDetailSchema.parse(item));
    fireEvent.click(await screen.findByText("精选评论"));
    const row = await screen.findByRole(role);
    expect(row).toHaveTextContent(text);
    if (action) expect(within(row).getByRole("button", { name: action })).toBeEnabled();
    else expect(within(row).queryByRole("button")).toBeNull();
  });

  it("keeps keyboard focus on the same toggle as a long comment collapses", async ({ onTestFinished }) => {
    const user = userEvent.setup();
    const text = snapshot.floors[0]!.text;
    let measure: () => void;
    vi.stubGlobal("ResizeObserver", class extends ResizeObserver {
      constructor(private notify: () => void) { super(notify); }
      observe(el: Element) { if (el.textContent === text) measure = this.notify; }
    });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    open({ ...ready, timeline: [] });
    const body = await screen.findByText(text);
    // jsdom has no layout. Model eight lines in a six-line viewport, then the full height.
    body.style.lineHeight = "20px";
    body.style.overflowY = "hidden";
    Object.defineProperty(body, "scrollHeight", { value: 160 });
    const resize = (height: number) => act(() => {
      Object.defineProperty(body, "clientHeight", { value: height, configurable: true });
      measure();
    });
    resize(120);
    const toggle = screen.getByRole("button", { name: "展开" });
    toggle.focus();
    await user.keyboard("{Enter}");
    resize(160);
    expect(toggle).toHaveAccessibleName("收起");
    await user.keyboard("{Enter}");
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAccessibleName("展开");
  });

  it("uses the CLI note and import time without source or comment controls", async () => {
    open(InspirationItemDetailSchema.parse(contract.item_local));
    expect(await screen.findByText("口型参考")).toBeVisible();
    expect(screen.getByText("本地")).toBeVisible();
    expect(screen.getByText("命令行导入", { exact: false })).toHaveAttribute("dateTime", contract.item_local.imported_at);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByText("评论区")).toBeNull();
  });

  it("defaults to the timeline, switches by keyboard, and restores focus after preview", async () => {
    const user = userEvent.setup();
    open(ready);
    const timeline = await screen.findByRole("tab", { name: "时间线 1" });
    expect(timeline).toHaveAttribute("aria-selected", "true");
    act(() => timeline.focus());
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "精选评论 2" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText(snapshot.ai_points[0]!)).toBeVisible();
    expect(within(screen.getByRole("tabpanel")).getByText("作者")).toBeVisible();
    const thumb = screen.getByRole("button", { name: "评论配图 1/1" });
    const variant = snapshot.floors[0]!.images[0]!;
    expect(thumb.querySelector("img")?.src).toContain(variant.thumb);
    await user.click(thumb);
    const modal = await screen.findByRole("dialog", { name: "评论配图 1/1" });
    expect(modal.parentElement?.closest("[role=dialog]")).toHaveAccessibleName("灵感详情");
    expect(modal.querySelector("img")?.src).toContain(variant.display);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(thumb).toHaveFocus());
    expect(screen.getByRole("dialog", { name: "灵感详情" })).toBeVisible();
  });

  it("keeps the original floors visible and one retry when the refresh fails", async () => {
    open({ ...ready, timeline: [] });
    const update = await screen.findByRole("button", { name: "更新评论" });
    vi.mocked(api.refreshInspirationComments).mockResolvedValue(InspirationCommentRefreshSchema.parse(contract.comments_refresh_202_failed));
    vi.mocked(api.getInspirationCommentJob).mockResolvedValue(InspirationCommentJobSchema.parse(contract.comments_job_failed));
    vi.mocked(api.getInspirationItem).mockResolvedValue({ ...failed, timeline: [] });
    vi.useFakeTimers();
    fireEvent.click(update);
    await tick(20);
    expect(screen.getByRole("button", { name: "更新中" })).toBeDisabled();
    expect(screen.getByText(snapshot.floors[0]!.text)).toBeVisible();
    await tick(3010);
    expect(screen.getByRole("alert")).toHaveTextContent("评论服务额度不足");
    expect(screen.getByRole("alert")).toHaveTextContent("已保留");
    expect(screen.getByText(snapshot.floors[0]!.text)).toBeVisible();
    expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
    expect(screen.queryByText("更新评论")).toBeNull();
    expect(screen.getByRole("img", { name: "评论更新失败" })).toBeVisible();
  });

  it.each([
    {
      floors: [snapshot.floors[0]!, { ...snapshot.floors[1]!, id: "new1" }, { ...snapshot.floors[1]!, id: "new2" }],
      message: "已更新，新增 2 条精选",
    },
    { floors: snapshot.floors, message: "已是最新，未发现新的高价值评论" },
  ])("reports $message for four seconds based on selected IDs", async ({ floors, message }) => {
    open({ ...ready, timeline: [] });
    const update = await screen.findByRole("button", { name: "更新评论" });
    vi.mocked(api.refreshInspirationComments).mockResolvedValue(InspirationCommentRefreshSchema.parse(contract.comments_refresh_202_ready));
    vi.mocked(api.getInspirationCommentJob).mockResolvedValue(InspirationCommentJobSchema.parse(contract.comments_job_ready));
    vi.mocked(api.getInspirationItem).mockResolvedValue({
      ...ready, timeline: [], comments: { ...snapshot, floors, total: floors.length },
    });
    vi.useFakeTimers();
    fireEvent.click(update);
    await tick(20);
    await tick(3010);
    expect(screen.getByText(message)).toBeVisible();
    await tick(4000);
    expect(screen.queryByText(message)).toBeNull();
    expect(api.getInspirationCommentJob).toHaveBeenCalledTimes(1);
    expect(api.refreshInspirationComments).toHaveBeenCalledTimes(1);
  });

  it("follows a 409 owner's job without replaying a write or claiming success", async () => {
    open(initial);
    fireEvent.click(await screen.findByText("精选评论"));
    const fetch = await screen.findByRole("button", { name: "获取评论" });
    vi.mocked(api.refreshInspirationComments).mockRejectedValue(conflict);
    vi.mocked(api.getInspirationItem).mockResolvedValueOnce(pending).mockResolvedValue(ready);
    vi.mocked(api.getInspirationCommentJob).mockResolvedValue(InspirationCommentJobSchema.parse(contract.comments_job_ready));
    vi.useFakeTimers();
    fireEvent.click(fetch);
    await tick(20);
    await tick(3010);
    expect(api.getInspirationCommentJob).toHaveBeenCalledWith("ws-1", ready.platform, ready.platform_item_id, pending.comments!.refresh_job_id, expect.any(AbortSignal));
    expect(api.refreshInspirationComments).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("tablist")).toBeVisible();
    expect(screen.queryByText("已更新", { exact: false })).toBeNull();
  });

  it("offers a manual retry on a conflict without a job to follow", async () => {
    open(initial);
    fireEvent.click(await screen.findByText("精选评论"));
    vi.mocked(api.refreshInspirationComments).mockRejectedValue(conflict);
    fireEvent.click(await screen.findByRole("button", { name: "获取评论" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("其他成员正在更新，请稍后查看");
    expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
    expect(api.refreshInspirationComments).toHaveBeenCalledTimes(1);
    expect(api.getInspirationCommentJob).not.toHaveBeenCalled();
  });

  it.each([ready, failed])("uses the $comments.status snapshot if polling fails after completion", async (item) => {
    open({ ...ready, timeline: [] });
    const update = await screen.findByRole("button", { name: "更新评论" });
    vi.mocked(api.refreshInspirationComments).mockResolvedValue(InspirationCommentRefreshSchema.parse(contract.comments_refresh_202));
    vi.mocked(api.getInspirationCommentJob).mockRejectedValue(new ApiError("Bad gateway", 502, ""));
    vi.mocked(api.getInspirationItem).mockResolvedValue({ ...item, timeline: [] });
    vi.useFakeTimers();
    fireEvent.click(update);
    await tick(3010);
    expect(screen.getByText(snapshot.floors[0]!.text)).toBeVisible();
    if (item === failed) expect(screen.getByRole("alert")).toHaveTextContent("评论服务额度不足");
    else {
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByText("已是最新，未发现新的高价值评论")).toBeVisible();
    }
    await tick(10_000);
    expect(api.getInspirationCommentJob).toHaveBeenCalledTimes(1);
    expect(api.refreshInspirationComments).toHaveBeenCalledTimes(1);
  });

  it("rechecks a pending job after a gateway error but stops on a job-only denial", async () => {
    vi.useFakeTimers();
    open({ ...pending, timeline: [] });
    vi.mocked(api.getInspirationCommentJob)
      .mockRejectedValueOnce(new ApiError("Bad gateway", 502, ""))
      .mockRejectedValue(new ApiError("Forbidden", 403, ""));
    await tick(3010);
    expect(api.getInspirationItem).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "更新中" })).toBeDisabled();
    await tick(3010);
    expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
    await tick(10_000);
    expect(api.getInspirationCommentJob).toHaveBeenCalledTimes(2);
    expect(api.refreshInspirationComments).not.toHaveBeenCalled();
  });

  it.each(["unknown", "succeeded"])("waits for a fresh detail after reconnect when progress is %s", async (status) => {
    open({ ...ready, timeline: [] });
    const update = await screen.findByRole("button", { name: "更新评论" });
    const job = InspirationCommentRefreshSchema.parse(contract.comments_refresh_202_ready);
    vi.mocked(api.refreshInspirationComments).mockResolvedValue(job);
    const progress = vi.mocked(api.getInspirationCommentJob);
    if (status === "unknown") progress.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    progress.mockResolvedValue(InspirationCommentJobSchema.parse(contract.comments_job_ready));
    vi.mocked(api.getInspirationItem).mockResolvedValue({ ...ready, timeline: [] });
    if (status === "unknown") {
      vi.mocked(api.getInspirationItem).mockResolvedValueOnce({
        ...ready, timeline: [], comments: { ...snapshot, refresh_job_id: job.job_id },
      });
    }
    vi.useFakeTimers();
    fireEvent.click(update);
    await tick(20);
    const message = "已是最新，未发现新的高价值评论";
    try {
      onlineManager.setOnline(false);
      await tick(3010);
      expect(api.getInspirationItem).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(message)).toBeNull();
    } finally {
      onlineManager.setOnline(true);
      await tick(20);
    }
    await tick(3010);
    expect(screen.getByText(message)).toBeVisible();
    expect(progress).toHaveBeenCalledTimes(status === "unknown" ? 2 : 1);
    expect(api.refreshInspirationComments).toHaveBeenCalledTimes(1);
  });

  it("reports the current write conflict over a saved quota failure", async () => {
    open({ ...failed, timeline: [] });
    const retry = await screen.findByRole("button", { name: "重试" });
    vi.mocked(api.refreshInspirationComments).mockResolvedValue(InspirationCommentRefreshSchema.parse(contract.comments_refresh_202_failed));
    vi.mocked(api.getInspirationCommentJob).mockResolvedValue(InspirationCommentJobSchema.parse({
      ...contract.comments_job_failed, error: { code: "original_changed", message: "原件已变更，请刷新后重试" },
    }));
    vi.useFakeTimers();
    fireEvent.click(retry);
    await tick(3010);
    expect(screen.getByText(snapshot.floors[0]!.text)).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("原件已变更");
  });

  it("follows the same active job after an explicit retry gets a 409", async () => {
    vi.useFakeTimers();
    open({ ...pending, timeline: [] });
    vi.mocked(api.getInspirationCommentJob).mockRejectedValueOnce(new ApiError("Forbidden", 403, ""))
      .mockResolvedValue(InspirationCommentJobSchema.parse(contract.comments_job_queued));
    vi.mocked(api.refreshInspirationComments).mockRejectedValue(conflict);
    await tick(3010);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await tick(3010);
    expect(api.refreshInspirationComments).toHaveBeenCalledTimes(1);
    expect(api.getInspirationCommentJob).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "更新中" })).toBeDisabled();
  });

  it("does not show a cached snapshot or poll again after losing access", async () => {
    vi.useFakeTimers();
    open({ ...ready, timeline: [], comments: { ...snapshot, refresh_job_id: "running" } });
    await tick(20);
    expect(screen.getByText(snapshot.floors[0]!.text)).toBeVisible();
    const denied = new ApiError("Forbidden", 403, "Forbidden");
    vi.mocked(api.getInspirationItem).mockRejectedValue(denied);
    vi.mocked(api.getInspirationCommentJob).mockRejectedValue(denied);
    await tick(3010);
    expect(screen.queryByText(snapshot.floors[0]!.text)).toBeNull();
    await tick(10_000);
    expect(api.getInspirationCommentJob).toHaveBeenCalledTimes(1);
  });

  it("slows an existing job after 90 seconds and stops when the dialog closes", async () => {
    vi.mocked(api.getInspirationCommentJob).mockResolvedValue(InspirationCommentJobSchema.parse(contract.comments_job_queued));
    vi.useFakeTimers();
    open({ ...pending, timeline: [] });
    await tick(20);
    await tick(90_000);
    expect(screen.getByText("耗时较长", { exact: false })).toBeVisible();
    await tick(9000);
    expect(api.getInspirationCommentJob).toHaveBeenCalledTimes(30);
    await tick(1000);
    expect(api.getInspirationCommentJob).toHaveBeenCalledTimes(31);
    fireEvent.click(screen.getByRole("button", { name: "关闭详情" }));
    await tick(20_000);
    expect(api.getInspirationCommentJob).toHaveBeenCalledTimes(31);
    expect(api.refreshInspirationComments).not.toHaveBeenCalled();
  });
});

describe("InspirationPlayerSurface", () => {
  it("keeps category tags read-only for ordinary members", async () => {
    vi.mocked(api.getInspirationItem).mockResolvedValue(categorizedDetail);
    const user = userEvent.setup();
    render(playerTree(categorizedDetail, undefined, "ws-1", false, { categories: categoryOptions }));
    await user.click(screen.getByRole("button", { name: "open" }));

    expect(await screen.findByTitle("设计/构图")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "修改分类" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "修改用途" })).not.toBeInTheDocument();
    expect(screen.getByText("未标注")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "参考素材" })).not.toBeInTheDocument();
  });

  it("shows members only the selected purposes and the confirmation status", async () => {
    vi.mocked(api.getInspirationItem).mockResolvedValue({ ...detail, purposes: ["technique"], purposes_pinned: true });
    renderPlayer(card);
    fireEvent.click(screen.getByText("open"));
    expect(await screen.findByText("技法经验")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "技法经验" })).not.toBeInTheDocument();
    expect(screen.queryByText("参考素材")).not.toBeInTheDocument();
    expect(screen.getByText("已人工确认")).toHaveAttribute("title", "重新归类不会覆盖");
  });

  it("keeps purposes read-only until edited and discards the draft on Escape or cancel", async () => {
    vi.mocked(api.getInspirationItem).mockResolvedValue({ ...detail, purposes: ["technique"] });
    const user = userEvent.setup();
    render(playerTree(card, undefined, "ws-1", false, { isAdmin: true }));
    await user.click(screen.getByText("open"));
    await user.click(await screen.findByText("技法经验"));
    expect(screen.queryByRole("button", { name: "技法经验" })).toBeNull();
    expect(screen.queryByText("参考素材")).toBeNull();
    const edit = () => screen.getByRole("button", { name: "修改用途" });
    await user.click(edit());
    const technique = screen.getByRole("button", { name: "技法经验" });
    const reference = screen.getByRole("button", { name: "参考素材" });
    expect(reference).toHaveFocus();
    expect(technique).toHaveAttribute("aria-disabled", "true");
    expect(technique).toHaveAccessibleDescription(zhHansInspiration.player.purposes_min);
    await user.click(technique);
    expect(technique).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    await user.click(reference);
    await user.click(technique);
    expect(reference).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(edit()).toHaveFocus());
    await user.click(edit());
    expect(screen.getByRole("button", { name: "参考素材" })).toHaveAttribute("aria-pressed", "false");
    await user.click(screen.getByRole("button", { name: "参考素材" }));
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByText("参考素材")).toBeNull();
    expect(api.updateInspirationItemPurposes).not.toHaveBeenCalled();
  });

  it("shows the saved purposes before the PUT resolves and undoes without scrolling the post again", async () => {
    const initial: InspirationItemDetail = {
      ...detail, content_type: "post", slice: null, paragraphs: ["Intro"], purposes: ["technique"],
    };
    vi.mocked(api.getInspirationItem).mockResolvedValue(initial);
    const write = Promise.withResolvers<{ operation_id: string }>();
    vi.mocked(api.updateInspirationItemPurposes).mockReturnValue(write.promise);
    const client = new QueryClient();
    render(playerTree(initial, client, "ws-1", false, { isAdmin: true }));
    fireEvent.click(screen.getByText("open"));
    fireEvent.click(await screen.findByRole("button", { name: "修改用途" }));
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "参考素材" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByText("已人工确认")).toBeInTheDocument();
    expect(screen.getByText("参考素材")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    const edit = screen.getByRole("button", { name: "修改用途" });
    await waitFor(() => expect(edit).toHaveFocus());
    fireEvent.click(edit);
    expect(screen.queryByRole("button", { name: "参考素材" })).toBeNull();
    expect(api.updateInspirationItemPurposes).toHaveBeenCalledWith("ws-1", "douyin", "one", ["reference", "technique"]);
    expect(client.getQueryData(inspirationKeys.item("ws-1", "douyin", "one"))).toMatchObject({
      purposes: ["reference", "technique"], purposes_pinned: true,
    });
    expect(toast.success).not.toHaveBeenCalled();
    write.resolve({ operation_id: "op-purpose" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(
      "已更新用途：参考素材和技法经验", expect.objectContaining({ duration: 8000 }),
    ));
    toast.success.mock.calls[0]![1].action.onClick();
    await waitFor(() => expect(screen.queryByText("已人工确认")).not.toBeInTheDocument());
    expect(screen.queryByText("参考素材")).toBeNull();
    expect(api.undoInspirationOperation).toHaveBeenCalledWith("ws-1", "op-purpose");
    await new Promise(requestAnimationFrame);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("rolls back a first purpose on failure (dialog reopened: %s)", async (reopen) => {
    const write = Promise.withResolvers<{ operation_id: string }>();
    vi.mocked(api.updateInspirationItemPurposes).mockReturnValue(write.promise);
    render(playerTree(card, undefined, "ws-1", false, { isAdmin: true }));
    fireEvent.click(screen.getByText("open"));
    fireEvent.click(await screen.findByRole("button", { name: "修改用途" }));
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "参考素材" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.updateInspirationItemPurposes).toHaveBeenCalledTimes(1));
    if (reopen) {
      fireEvent.click(screen.getByRole("button", { name: "关闭详情" }));
      fireEvent.click(screen.getByText("open"));
      fireEvent.click(screen.getByRole("button", { name: "修改用途" }));
      expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
      expect(api.getInspirationItem).toHaveBeenCalledTimes(1);
    }
    expect(screen.getByText("已人工确认")).toBeInTheDocument();
    write.reject(new Error("offline"));
    expect(await screen.findByText("未标注")).toBeInTheDocument();
    if (reopen) expect(toast.error).toHaveBeenCalledWith(zhHansInspiration.player.purposes_failed);
    else expect(await screen.findByRole("alert")).toHaveTextContent(zhHansInspiration.player.purposes_failed);
    expect(screen.queryByText("已人工确认")).not.toBeInTheDocument();
    expect(screen.queryByText("参考素材")).toBeNull();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("updates categories inline, refreshes the dialog and offers working undo", async () => {
    let currentDetail = categorizedDetail;
    vi.mocked(api.getInspirationItem).mockImplementation(async () => currentDetail);
    vi.mocked(api.updateInspirationItemCategories).mockImplementation(async (_ws, _platform, _id, paths) => {
      currentDetail = { ...currentDetail, category: paths[0] ?? null, categories: paths };
      return { operation_id: "op-categories" };
    });
    const user = userEvent.setup();
    render(playerTree(categorizedDetail, undefined, "ws-1", false, { categories: categoryOptions, isAdmin: true }));
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "修改分类" }));
    await user.click(screen.getByRole("checkbox", { name: "旅行" }));
    await user.click(screen.getByRole("button", { name: "保存" }));

    await screen.findByRole("button", { name: "修改分类" });
    expect(api.updateInspirationItemCategories).toHaveBeenCalledWith("ws-1", "douyin", "one", ["设计/构图", "旅行"]);
    expect(screen.getByTitle("设计/构图")).toBeInTheDocument();
    expect(screen.getByTitle("旅行")).toBeInTheDocument();
    const success = toast.success.mock.calls.find(([message]) => String(message).startsWith("已更新分类："));
    expect(success).toBeDefined();
    const options = success?.[1] as { action: { label: string; onClick: () => void } };
    expect(options.action.label).toBe("撤销");
    await options.action.onClick();
    await waitFor(() => expect(api.undoInspirationOperation).toHaveBeenCalledWith("ws-1", "op-categories"));
  });

  it("uses the canonical saved detail when parent and child categories are both selected", async () => {
    let currentDetail = categorizedDetail;
    vi.mocked(api.getInspirationItem).mockImplementation(async () => currentDetail);
    vi.mocked(api.updateInspirationItemCategories).mockImplementation(async () => {
      currentDetail = { ...currentDetail, category: "设计/构图", categories: ["设计/构图"] };
      return { operation_id: "op-categories" };
    });
    const user = userEvent.setup();
    render(playerTree(categorizedDetail, undefined, "ws-1", false, { categories: categoryOptions, isAdmin: true }));
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "修改分类" }));
    await user.click(screen.getByRole("checkbox", { name: "设计" }));
    await user.click(screen.getByRole("button", { name: "保存" }));

    await screen.findByRole("button", { name: "修改分类" });
    expect(api.updateInspirationItemCategories).toHaveBeenCalledWith(
      "ws-1", "douyin", "one", ["设计/构图", "设计"],
    );
    expect(screen.getByTitle("设计/构图")).toBeInTheDocument();
    expect(screen.queryByTitle("设计")).not.toBeInTheDocument();
    const success = toast.success.mock.calls.find(([message]) => String(message).startsWith("已更新分类："));
    expect(success?.[0]).toBe("已更新分类：设计/构图");
    const options = success?.[1] as { action: { label: string; onClick: () => void } };
    await options.action.onClick();
    await waitFor(() => expect(api.undoInspirationOperation).toHaveBeenCalledWith("ws-1", "op-categories"));
  });

  it("keeps the committed operation undoable when the saved detail cannot be reloaded", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
    vi.mocked(api.getInspirationItem)
      .mockResolvedValueOnce(categorizedDetail)
      .mockRejectedValue(new Error("503"));
    vi.mocked(api.updateInspirationItemCategories).mockResolvedValue({ operation_id: "op-categories" });
    const user = userEvent.setup();
    render(playerTree(categorizedDetail, queryClient, "ws-1", false, { categories: categoryOptions, isAdmin: true }));
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "修改分类" }));
    await user.click(screen.getByRole("checkbox", { name: "旅行" }));
    await user.click(screen.getByRole("button", { name: "保存" }));

    await screen.findByRole("button", { name: "修改分类" });
    await waitFor(() => expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: inspirationKeys.all("ws-1") }));
    expect(screen.queryByText("保存失败，分类未改变。请重试。")).not.toBeInTheDocument();
    expect(screen.queryByTitle("旅行")).not.toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
    const warning = toast.warning.mock.calls.find(([message]) => message === "已保存，详情暂未刷新");
    expect(warning).toBeDefined();
    const options = warning?.[1] as { action: { label: string; onClick: () => void } };
    expect(options.action.label).toBe("撤销");
    await options.action.onClick();
    await waitFor(() => expect(api.undoInspirationOperation).toHaveBeenCalledWith("ws-1", "op-categories"));
  });

  it("retains failed edits, enforces a non-empty selection and restores focus on Escape", async () => {
    const manyCategories = [
      ...categoryOptions,
      ...Array.from({ length: 6 }, (_, index): InspirationCategory => ({
        id: `extra-${index}`, path: `额外${index}`, parent: null, hue: index * 40,
      })),
    ];
    vi.mocked(api.getInspirationItem).mockResolvedValue(categorizedDetail);
    vi.mocked(api.updateInspirationItemCategories).mockRejectedValue(new TypeError("offline"));
    const user = userEvent.setup();
    render(playerTree(categorizedDetail, undefined, "ws-1", false, {
      categories: manyCategories, isAdmin: true, list: [categorizedDetail, card],
    }));
    await user.click(screen.getByRole("button", { name: "open" }));
    // Move focus before the first frame, then type without clicking the input again.
    fireEvent.click(await screen.findByRole("button", { name: "修改分类" }));
    const remove = screen.getByRole("button", { name: "移除分类 设计/构图" });
    expect(remove).toHaveFocus();
    const search = screen.getByRole("textbox", { name: "搜索分类" });
    search.focus();
    await new Promise(requestAnimationFrame);
    await user.keyboard("旅行{ArrowRight}");
    expect(search).toHaveFocus();
    expect(search).toHaveValue("旅行");
    expect(screen.getByRole("checkbox", { name: "旅行" })).toBeInTheDocument();
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    await user.click(remove);
    expect(screen.getByText("至少选择一个分类")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: "旅行" }));
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("保存失败，分类未改变。请重试。");
    expect(screen.getByRole("checkbox", { name: "旅行" })).toBeChecked();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByRole("button", { name: "修改分类" })).toHaveFocus());
  });

  it("labels all timeline sources and filters only the selected source", async () => {
    vi.mocked(api.getInspirationItem).mockResolvedValue({
      ...detail,
      timeline: [
        { start_seconds: 0, attribute: null, text: "语音内容" },
        { start_seconds: 3, attribute: "字幕", text: "字幕内容" },
        { start_seconds: 5, attribute: "新增画面类型", text: "画面内容" },
      ],
    });
    const user = userEvent.setup();
    renderPlayer(detail);
    await user.click(screen.getByRole("button", { name: "open" }));

    expect(await screen.findByText("语音文字稿")).toBeInTheDocument();
    expect(screen.getByText("画面字幕")).toBeInTheDocument();
    expect(screen.getByText("画面描述")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "按内容来源筛选" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "字幕1" }));
    expect(screen.getByText("字幕内容")).toBeInTheDocument();
    expect(screen.queryByText("语音内容")).not.toBeInTheDocument();
    expect(screen.queryByText("画面内容")).not.toBeInTheDocument();
  });

  it("explains missing speech without showing a redundant single-source filter", async () => {
    vi.mocked(api.getInspirationItem).mockResolvedValue({
      ...detail,
      timeline: [{ start_seconds: 0, attribute: "字幕", text: "只有字幕" }],
    });
    const user = userEvent.setup();
    renderPlayer(detail);
    await user.click(screen.getByRole("button", { name: "open" }));

    expect(await screen.findByText("未检测到语音文字稿")).toBeInTheDocument();
    expect(screen.getByText("只有字幕")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "按内容来源筛选" })).not.toBeInTheDocument();
  });

  it("replaces blank timeline and summary regions with explicit empty states", async () => {
    vi.mocked(api.getInspirationItem).mockResolvedValue({
      ...detail,
      summary: "  ",
      timeline: [{ start_seconds: 0, attribute: null, text: "  " }],
    });
    const user = userEvent.setup();
    renderPlayer(detail);
    await user.click(screen.getByRole("button", { name: "open" }));

    expect(await screen.findByText("暂无时间轴内容")).toBeInTheDocument();
    expect(screen.getByText("暂无摘要")).toBeInTheDocument();
  });
  it("keeps a concept preview bounded at its 45-second end", async () => {
    const user = userEvent.setup();
    const preview = { ...card, slice: { start_seconds: 0, end_seconds: 45, preferred_media: "video" as const } };
    renderPlayer(preview);
    await user.click(screen.getByRole("button", { name: "preview" }));
    const video = document.querySelector("video")!;
    fireEvent.loadedMetadata(video);
    video.currentTime = 45;
    fireEvent.timeUpdate(video);

    expect(video.pause).toHaveBeenCalled();
    expect(video.currentTime).toBe(45);
    expect(screen.getByRole("button", { name: "继续播放" })).toBeInTheDocument();
  });

  it("plays the full video when the card has no explicit slice", async () => {
    const unsliced = InspirationCardSchema.parse({ ...card, slice: null });
    const user = userEvent.setup();
    renderPlayer(unsliced);
    await user.click(screen.getByRole("button", { name: "play" }));
    const video = document.querySelector("video")!;
    fireEvent.loadedMetadata(video);

    expect(video.currentTime).toBe(0);
    expect(new URL(video.src).pathname.endsWith("/media/video")).toBe(true);
    expect(screen.getByText("从 0:00 播放到 1:30")).toBeInTheDocument();
  });

  it("uses full playback for the ordinary play entry", async () => {
    const user = userEvent.setup();
    renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "play" }));
    const video = document.querySelector("video")!;
    fireEvent.loadedMetadata(video);
    vi.mocked(video.pause).mockClear();
    video.currentTime = 50;
    fireEvent.timeUpdate(video);

    expect(video.pause).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(50);
  });

  it("does not unlock a preview for programmatic positioning", async () => {
    const user = userEvent.setup();
    renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "preview" }));
    const video = document.querySelector("video")!;
    fireEvent.loadedMetadata(video);
    fireEvent.seeking(video);
    vi.mocked(video.pause).mockClear();
    video.currentTime = 30;
    fireEvent.timeUpdate(video);

    expect(video.pause).toHaveBeenCalled();
    expect(screen.getByText("从 0:12 播放到 0:24")).toBeInTheDocument();
  });

  it("uses full playback from the real inspiration chat anchor action", async () => {
    registerChatStore(createChatStore({ storage: localStorage }));
    const managementAgent: InspirationManagementAgent = {
      agent_id: "agent-1",
      agent: { id: "agent-1", name: "KB Agent", avatar_url: null },
      caller: { user_id: "user-1", name: "User", role: "member" },
    };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    render(
      <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
        <QueryClientProvider client={queryClient}>
          <InspirationPlayerProvider workspaceId="ws-1">
            <InspirationChat
              workspaceId="ws-1"
              managementAgent={managementAgent}
              isAdmin={false}
              focus={{ view: "gallery" }}
              onOpenConcept={vi.fn()}
              onRequestAgentPicker={vi.fn()}
            />
            <InspirationPlayerSurface categories={[]} isAdmin={false} />
          </InspirationPlayerProvider>
        </QueryClientProvider>
      </I18nProvider>,
    );
    await user.click(screen.getByRole("button", { name: "打开与KB Agent的对话" }));
    await user.click(await screen.findByRole("button", { name: "锚点播放" }));
    const video = document.querySelector("video")!;
    fireEvent.loadedMetadata(video);
    vi.mocked(video.pause).mockClear();
    video.currentTime = 50;
    fireEvent.timeUpdate(video);

    expect(video.pause).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(50);
  });

  it("unlocks full playback when the detail dialog opens", async () => {
    const user = userEvent.setup();
    renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "preview" }));
    const video = document.querySelector("video")!;
    await user.click(screen.getByRole("button", { name: "open" }));
    vi.mocked(video.pause).mockClear();
    video.currentTime = 50;
    fireEvent.timeUpdate(video);

    expect(video.pause).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(50);
    expect(screen.getByText("从 0:12 播放到 1:30")).toBeInTheDocument();
  });

  it("unlocks full playback when the user drags the progress control", async () => {
    const user = userEvent.setup();
    renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "preview" }));
    const video = document.querySelector("video")!;
    fireEvent.seeking(video);
    vi.mocked(video.pause).mockClear();
    video.currentTime = 50;
    fireEvent.timeUpdate(video);

    expect(video.pause).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(50);
  });

  it("seeks timeline lines on the existing media node", async () => {
    vi.mocked(api.getInspirationItem).mockResolvedValue({
      ...detail,
      timeline: [
        { start_seconds: 0, attribute: null, text: "First line" },
        { start_seconds: 52, attribute: null, text: "Second line" },
      ],
    });
    const user = userEvent.setup();
    renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "preview" }));
    await user.click(screen.getByRole("button", { name: "open" }));
    const video = document.querySelector("video")!;
    const timelineLine = await screen.findByText("Second line");
    await user.click(timelineLine.closest("button")!);
    fireEvent.loadedMetadata(video);

    expect(document.querySelector("video")).toBe(video);
    expect(video.currentTime).toBe(52);
    fireEvent.timeUpdate(video);
    expect(timelineLine.closest("button")).toHaveAttribute("aria-current", "time");
    expect(vi.mocked(HTMLMediaElement.prototype.play)).toHaveBeenCalled();

    await user.click(screen.getByText("First line").closest("button")!);
    fireEvent.loadedMetadata(video);
    expect(document.querySelector("video")).toBe(video);
    expect(video.currentTime).toBe(0);
  });

  it("blocks non-http original links", async () => {
    vi.mocked(api.getInspirationItem).mockResolvedValue({ ...detail, url: "javascript:alert(1)" });
    const user = userEvent.setup();
    renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "open" }));

    expect(await screen.findByText("A real item")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "打开原始内容" })).not.toBeInTheDocument();
  });

  it("renders every post image and retries failed images through the direct stream", async () => {
    const post: InspirationItemDetail = {
      ...detail,
      item_key: "xhs:post",
      platform: "xhs",
      platform_item_id: "post",
      content_type: "post",
      has_cover: true,
      slice: null,
      post: { highlight_paragraph: 0, page_count: 2, aspect_ratio: "3:4" },
      paragraphs: ["paragraph"],
      images: ["page-0", "page-1"],
    };
    vi.mocked(api.getInspirationItem).mockResolvedValue(post);
    const user = userEvent.setup();
    renderPlayer(post);
    await user.click(screen.getByRole("button", { name: "open" }));

    const first = await screen.findByRole("img", { name: "A real item 1" }) as HTMLImageElement;
    expect(screen.queryByRole("img", { name: "A real item 2" })).toBeNull();
    expect(new URL(first.src).pathname.endsWith("/media/page-0")).toBe(true);
    fireEvent.error(first);
    await waitFor(() => expect(new URL(first.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.error(first);
    expect(await screen.findByText("暂无封面")).toBeInTheDocument();
    expect(first).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "下一张" }));
    const second = screen.getByRole("img", { name: "A real item 2" }) as HTMLImageElement;
    expect(new URL(second.src).pathname.endsWith("/media/page-1")).toBe(true);
    expect(new URL(second.src).searchParams.get("fallback")).toBeNull();
    fireEvent.error(second);
    await waitFor(() => expect(new URL(second.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.error(second);
    await waitFor(() => expect(second).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "图片 1/2" }));
    expect(screen.getByRole("img", { name: "A real item 1" })).toBeVisible();
  });

  it("uses cover text and tagline when a post has no image", async () => {
    const post: InspirationItemDetail = {
      ...detail,
      content_type: "post",
      has_cover: false,
      slice: null,
      post: {
        highlight_paragraph: 0,
        page_count: 1,
        aspect_ratio: "3:4",
        cover_text: "无图也有重点",
        tagline: "保留原帖的文字封面",
      },
      paragraphs: ["paragraph"],
    };
    vi.mocked(api.getInspirationItem).mockResolvedValue(post);
    const user = userEvent.setup();
    renderPlayer(post);
    await user.click(screen.getByRole("button", { name: "open" }));

    expect(await screen.findByText("无图也有重点")).toBeInTheDocument();
    expect(await screen.findByRole("tab", { name: "精选评论 0" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("暂无高价值评论")).toBeVisible();
    expect(screen.queryByRole("button", { name: "获取评论" })).toBeNull();
    expect(screen.getByText("保留原帖的文字封面")).toBeInTheDocument();
    expect(screen.queryByText("暂无封面")).not.toBeInTheDocument();
  });

  it("retries media through the direct stream once and recovers on Wiki restore", async () => {
    const user = userEvent.setup();
    renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "wiki" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    const video = document.querySelector("video") as HTMLVideoElement;

    fireEvent.error(video);
    await waitFor(() => expect(new URL(video.src).searchParams.get("fallback")).toBe("1"));
    expect(new URL(video.src).searchParams.get("workspace_id")).toBe("ws-1");
    fireEvent.error(video);
    expect(await screen.findByRole("alert")).toHaveTextContent("媒体加载失败");
    expect(video.src.split("fallback=1")).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(new URL(video.src).searchParams.get("fallback")).toBeNull());
    expect(screen.queryByText("媒体加载失败，原始地址和直连地址均不可用。")).not.toBeInTheDocument();
    fireEvent.error(video);
    await waitFor(() => expect(new URL(video.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.error(video);
    expect(await screen.findByRole("alert")).toHaveTextContent("媒体加载失败");

    await user.click(screen.getByRole("button", { name: "收起后台续播" }));
    expect(screen.getByRole("region", { name: "正在播放" })).toBeInTheDocument();
    expect(document.querySelector("video")).toBe(video);
    await user.click(screen.getByRole("button", { name: "打开正在播放的 A real item" }));
    await waitFor(() => expect(new URL(video.src).searchParams.get("fallback")).toBeNull());
    expect(screen.queryByText("媒体加载失败，原始地址和直连地址均不可用。")).not.toBeInTheDocument();
  });

  it("continues playback exactly once through fallback", async () => {
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    renderPlayer(card);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    const video = document.querySelector("video")!;
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(12);
    play.mockClear();
    video.currentTime = 18;

    fireEvent.error(video);
    await waitFor(() => expect(new URL(video.src).searchParams.get("fallback")).toBe("1"));
    video.currentTime = 0;
    fireEvent.loadedMetadata(video);

    expect(video.currentTime).toBe(18);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("uses the slice start when the original source fails before metadata", async () => {
    const user = userEvent.setup();
    renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "preview" }));
    const video = document.querySelector("video")!;

    fireEvent.error(video);
    await waitFor(() => expect(new URL(video.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.loadedMetadata(video);

    expect(video.currentTime).toBe(12);
  });

  it("preserves a deliberate seek to zero through fallback", async () => {
    const user = userEvent.setup();
    renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "preview" }));
    const video = document.querySelector("video")!;
    fireEvent.loadedMetadata(video);
    video.currentTime = 0;
    fireEvent.seeking(video);

    fireEvent.error(video);
    await waitFor(() => expect(new URL(video.src).searchParams.get("fallback")).toBe("1"));
    video.currentTime = 12;
    fireEvent.loadedMetadata(video);

    expect(video.currentTime).toBe(0);
  });

  it("remounts and repositions the same item at a different clip anchor", async () => {
    const user = userEvent.setup();
    const view = renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    const first = document.querySelector("video")!;
    fireEvent.loadedMetadata(first);
    expect(first.currentTime).toBe(12);
    fireEvent.error(first);
    await waitFor(() => expect(new URL(first.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.error(first);
    expect(await screen.findByRole("alert")).toHaveTextContent("媒体加载失败");

    const mountedClip: InspirationCard = {
      ...card,
      slice: { start_seconds: 30, end_seconds: 40, preferred_media: "video" },
    };
    await user.click(screen.getByRole("button", { name: "关闭详情" }));
    view.rerender(playerTree(mountedClip));
    await user.click(screen.getByRole("button", { name: "open" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    const replacement = document.querySelector("video")!;
    fireEvent.loadedMetadata(replacement);

    expect(replacement).not.toBe(first);
    expect(replacement.currentTime).toBe(30);
    expect(screen.queryByText("媒体加载失败，原始地址和直连地址均不可用。")).not.toBeInTheDocument();
  });

  it("keeps the source and playback controls when replaying a cloned card at the same anchor", async () => {
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(playerTree(card, queryClient));
    await user.click(screen.getByRole("button", { name: "wiki" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    const video = document.querySelector("video")!;
    const source = video.getAttribute("src");
    expect(source).toContain("media/video");
    await user.click(screen.getByRole("button", { name: "收起后台续播" }));

    const cloned = { ...card, slice: { ...card.slice! } };
    view.rerender(playerTree(cloned, queryClient, "ws-1", true));
    await user.click(screen.getByRole("button", { name: "wiki" }));

    expect(document.querySelector("video")).toBe(video);
    expect(video.getAttribute("src")).toBe(source);
    expect(play).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole("button", { name: "收起后台续播" }));
    await user.click(screen.getByRole("button", { name: "暂停" }));
    expect(video.pause).toHaveBeenCalled();
  });

  it("uses the mounted clip for real dialog playback without mutating cached detail", async () => {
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
    await user.click(screen.getByRole("button", { name: "关闭详情" }));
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
    await user.click(screen.getByRole("button", { name: "wiki" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    fireEvent.loadedMetadata(document.querySelector("video")!);
    await user.click(screen.getByRole("button", { name: "收起后台续播" }));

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
    await user.click(screen.getByRole("button", { name: "wiki" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    const video = document.querySelector("video")!;
    fireEvent.error(video);
    originalSource.reject(new DOMException("old source failed", "NotSupportedError"));
    await Promise.resolve();
    await waitFor(() => expect(new URL(video.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.loadedMetadata(video);
    await user.click(screen.getByRole("button", { name: "收起后台续播" }));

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
    await user.click(screen.getByRole("button", { name: "wiki" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));

    await user.click(screen.getByRole("button", { name: "关闭详情" }));
    view.rerender(playerTree(mountedClip));
    await user.click(screen.getByRole("button", { name: "wiki" }));
    await user.click(await screen.findByRole("button", { name: "播放视频切片" }));
    oldSource.reject(new DOMException("old source failed", "NotSupportedError"));
    await user.click(screen.getByRole("button", { name: "收起后台续播" }));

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

  it.each(["button", "escape", "backdrop"])("stops playback on %s dismissal without a mini player", async (via) => {
    const user = userEvent.setup();
    renderPlayer(card);
    await user.click(screen.getByText("play"));
    const dialog = screen.getByRole("dialog", { name: "灵感详情" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.queryByRole("button", { name: "下一条" })).toBeNull();
    expect(screen.queryByRole("button", { name: "收起后台续播" })).toBeNull();
    const video = document.querySelector("video")!;
    await user.keyboard("{ArrowRight}");
    expect(document.querySelector("video")).toBe(video);
    if (via === "escape") await user.keyboard("{Escape}");
    if (via === "button") await user.click(screen.getByRole("button", { name: "关闭详情" }));
    if (via === "backdrop") await user.click(document.querySelector('[data-slot="dialog-overlay"]')!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(video.pause).toHaveBeenCalled();
    expect(video).not.toHaveAttribute("src");
    expect(screen.queryByRole("region", { name: "正在播放" })).toBeNull();
  });

  it("hides both navigation buttons for a single list item", () => {
    render(playerTree(card, undefined, "ws-1", false, { list: [card] }));
    fireEvent.click(screen.getByText("open"));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.queryByRole("button", { name: "上一条" })).toBeNull();
    expect(dialog.queryByRole("button", { name: "下一条" })).toBeNull();
  });

  it("navigates the supplied anchors and leaves media, tabs and nested previews in control", async () => {
    const user = userEvent.setup();
    const first = InspirationItemDetailSchema.parse(contract.comments_ready);
    const second = { ...first, slice: { start_seconds: 5, end_seconds: 12, preferred_media: "video" as const } };
    const post = InspirationItemDetailSchema.parse(contract.item_post);
    vi.mocked(api.getInspirationItem).mockImplementation(async (_, _platform, id) => id === post.platform_item_id ? post : first);
    render(playerTree(first, undefined, "ws-1", true, { list: [first, second, post], isAdmin: true }));
    await user.click(screen.getByText("open"));
    const previousButton = screen.getByRole("button", { name: "上一条" });
    expect(previousButton).toHaveAttribute("aria-disabled", "true");
    const video = document.querySelector("video")!;
    fireEvent.keyDown(video, { key: "ArrowRight" });
    const tab = await screen.findByRole("tab", { name: "时间线 1" });
    act(() => tab.focus());
    await user.keyboard("{ArrowRight}");
    await user.click(screen.getByRole("button", { name: "修改用途" }));
    const dialog = screen.getByRole("dialog");
    const thumb = screen.getByRole("button", { name: "评论配图 1/1" });
    const nextButton = screen.getByRole("button", { name: "下一条" });
    // Dispatch before the next animation frame moves focus into the preview.
    act(() => thumb.focus());
    fireEvent.click(thumb);
    expect(dialog).toHaveAttribute("data-nested-dialog-open");
    expect(thumb).toHaveFocus();
    expect(fireEvent.keyDown(thumb, { key: "ArrowRight" })).toBe(true);
    fireEvent.click(nextButton);
    expect(screen.getByRole("dialog", { name: "评论配图 1/1" })).toBeVisible();
    fireEvent.keyDown(thumb, { key: "Escape" });
    await waitFor(() => expect(dialog).not.toHaveAttribute("data-nested-dialog-open"));
    await waitFor(() => expect(thumb).toHaveFocus());
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "修改用途" })).toBeVisible();
    expect(document.querySelector("video")).toBe(video);
    await user.click(nextButton);
    const next = document.querySelector("video")!;
    fireEvent.loadedMetadata(next);
    expect(next.currentTime).toBe(5);
    expect(video).not.toHaveAttribute("src");
    await user.click(nextButton);
    expect(await screen.findByText(post.title)).toBeVisible();
    expect(document.querySelector("video")).toBeNull();
    expect(nextButton).toHaveAttribute("aria-disabled", "true");
    expect(nextButton).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(document.querySelector("video")).not.toBeNull();
    await user.click(previousButton);
    expect(previousButton).toHaveAttribute("aria-disabled", "true");
    expect(previousButton).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    const restored = document.querySelector("video")!;
    fireEvent.loadedMetadata(restored);
    expect(restored.currentTime).toBe(5);
  });

  it("localizes detail metadata and preserves meaningful summary lines without an empty highlight", async () => {
    const richDetail = InspirationItemDetailSchema.parse({
      ...detail,
      highlight: "  ",
      summary: "  构图要点\n保持平衡  ",
      published_at: "2026-09-28T16:17:31+08:00",
      submitted_by: { user_id: "u", name: "张", via: "chat", note: "  来自晨会分享  " },
    });
    vi.mocked(api.getInspirationItem).mockResolvedValue(richDetail);
    const user = userEvent.setup();
    renderPlayer(card);
    await user.click(screen.getByRole("button", { name: "open" }));

    const summary = await screen.findByText((_, element) => element?.textContent === "构图要点\n保持平衡");
    expect(summary).toHaveClass("whitespace-pre-line");
    expect(screen.queryByText("一句话亮点")).not.toBeInTheDocument();
    expect(screen.getByText("来自晨会分享")).toBeInTheDocument();
    const published = screen.getByText(new Date("2026-09-28T16:17:31+08:00").toLocaleString("zh-Hans"));
    expect(published).toHaveAttribute("datetime", "2026-09-28T16:17:31+08:00");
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
