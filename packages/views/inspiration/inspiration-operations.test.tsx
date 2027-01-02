import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "@multica/core";
import { createAuthStore, registerAuthStore } from "@multica/core/auth";
import { createChatStore, registerChatStore, useChatStore } from "@multica/core/chat";
import { I18nProvider } from "@multica/core/i18n/react";
import type { CancelTaskResponse } from "@multica/core/types";
import { getTestResources } from "../test/i18n";
import zhHansInspiration from "../locales/zh-Hans/inspiration.json";
import {
  api,
  ApiError,
  inspirationKeys,
  InspirationCardSchema,
  InspirationManagementAgentSchema,
  InspirationIngestJobsSchema,
  InspirationIngestResultSchema,
  InspirationItemListSchema,
  InspirationOperationSchema,
  InspirationReviewItemSchema,
  InspirationReviewSchema,
  InspirationStatusSchema,
  InspirationSubmissionListSchema,
  InspirationUndoSchema,
  type InspirationCard,
  type InspirationReviewItem,
} from "@multica/core/api";
import type * as CoreApi from "@multica/core/api";
import contract from "../../core/api/__fixtures__/inspiration-contract.v1.json";
import type { ReactElement, ReactNode } from "react";
import { InspirationGallery } from "./gallery";
import { InspirationIngestControl } from "./ingest-control";
import { InspirationReview } from "./review";
import { InspirationSubmissions } from "./submissions";
import { InspirationChat } from "./inspiration-chat";

const { openItem, toast } = vi.hoisted(() => ({
  openItem: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("sonner", () => ({ toast }));
vi.mock("./player", () => ({ useInspirationPlayer: () => ({ openItem }) }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("../chat/components/chat-window-messages", () => ({
  ChatWindowMessages: ({ renderContent }: {
    renderContent: (content: string, renderDefault: (value: string) => ReactNode) => ReactNode;
  }) => renderContent("```kb-receipt\n{\"operation_id\":\"chat-op\",\"summary\":[\"已完成\"]}\n```", (value) => value),
}));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreApi>()),
  api: {
    getBaseUrl: vi.fn(() => ""),
    createChatSession: vi.fn(async () => ({ id: "session" })),
    sendChatMessage: vi.fn(),
    getPendingChatTask: vi.fn(async () => ({})),
    listChatDraftRestores: vi.fn(async () => ({ restores: [] })),
    cancelTaskById: vi.fn(),
    ingestInspiration: vi.fn(),
    listInspirationItems: vi.fn(),
    listInspirationIngestJobs: vi.fn(),
    getMyInspirationSubmissions: vi.fn(),
    getInspirationReview: vi.fn(),
    getInspirationStatus: vi.fn(),
    decideInspirationReview: vi.fn(),
    batchApproveInspirationReview: vi.fn(),
    dismissMyInspirationSubmissions: vi.fn(),
    undoInspirationOperation: vi.fn(),
  },
}));

function card(itemKey: string, title: string): InspirationCard {
  return InspirationCardSchema.parse({
    item_key: itemKey,
    title,
    platform: "bilibili",
    platform_item_id: itemKey,
    duration_seconds: 90,
    content_type: "video",
    submitted_by: null,
    has_cover: false,
    highlight: "真实亮点",
    category: null,
    categories: [],
    concepts: [],
    slice: { start_seconds: 1, end_seconds: 20, preferred_media: "video" },
    post: null,
  });
}

function renderWithQuery(ui: ReactElement, client = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
})) {
  return {
    client,
    ...render(
      <I18nProvider locale="zh-Hans" resources={getTestResources("zh-Hans")}>
        <QueryClientProvider client={client}>{ui}</QueryClientProvider>
      </I18nProvider>,
    ),
  };
}

beforeEach(() => {
  vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({ total: 0, items: [] }));
  vi.mocked(api.listInspirationIngestJobs).mockResolvedValue(InspirationIngestJobsSchema.parse({
    jobs: [{
      job_id: "job-1",
      batch_id: "batch-1",
      item_key: "video-1",
      status: "succeeded",
      error_code: null,
      created_at: "2026-12-21T08:00:00Z",
    }],
  }));
  vi.mocked(api.getMyInspirationSubmissions).mockResolvedValue(InspirationSubmissionListSchema.parse({
    my_pending_count: 0,
    items: [{ record_key: "ingest:video-1", state: "ok", item: card("video-1", "入库条目"), reject_reason: "" }],
  }));
  vi.mocked(api.ingestInspiration).mockResolvedValue(InspirationIngestResultSchema.parse({
    batch_id: "batch-2",
    submissions: [{ status: "queued", job_id: "job-2", item_key: "video-2" }],
  }));
  vi.mocked(api.getInspirationStatus).mockResolvedValue(InspirationStatusSchema.parse({
    caller: { user_id: "admin", name: "管理员", role: "admin" },
    categories: [
      { id: "comp", path: "美术 / 构图", parent: null, hue: 20 },
      { id: "light", path: "美术 / 光影", parent: null, hue: 40 },
    ],
    concepts: [],
    gallery_total: 0,
    my_pending_total: 0,
    ingest_running_total: 0,
    review_pending_total: 3,
  }));
  vi.mocked(api.decideInspirationReview).mockResolvedValue(InspirationOperationSchema.parse({ operation_id: "review-op" }));
  vi.mocked(api.batchApproveInspirationReview).mockResolvedValue(InspirationOperationSchema.parse({ operation_id: "batch-op" }));
  vi.mocked(api.dismissMyInspirationSubmissions).mockResolvedValue(InspirationOperationSchema.parse({ operation_id: "dismiss-op" }));
  vi.mocked(api.undoInspirationOperation).mockResolvedValue(InspirationUndoSchema.parse({ operation_id: "dismiss-op", undone: true }));
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("InspirationIngestControl", () => {
  it("does not start the two-second polling loop for paused jobs", async () => {
    vi.useFakeTimers();
    vi.mocked(api.listInspirationIngestJobs).mockResolvedValue(InspirationIngestJobsSchema.parse({
      jobs: [{
        job_id: "job-paused",
        batch_id: "batch-paused",
        item_key: null,
        status: "paused",
        error_code: null,
        created_at: "2026-12-21T08:00:00Z",
      }],
    }));
    vi.mocked(api.getInspirationStatus).mockResolvedValue(InspirationStatusSchema.parse({
      caller: { user_id: "member", name: "成员", role: "member" },
      categories: [],
      concepts: [],
      gallery_total: 0,
      my_pending_total: 0,
      ingest_running_total: 1,
      review_pending_total: 0,
    }));
    renderWithQuery(<InspirationIngestControl workspaceId="ws-1" isAdmin={false} />);

    await vi.waitFor(() => expect(api.listInspirationIngestJobs).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(screen.getByLabelText("1 个未完成任务（含暂停）")).toBeInTheDocument());
    await vi.advanceTimersByTimeAsync(2_100);

    expect(api.listInspirationIngestJobs).toHaveBeenCalledTimes(1);
  });

  it("polls active jobs, refreshes gallery and status on completion, then stops", async () => {
    vi.useFakeTimers();
    const jobs = {
      job_id: "job-1",
      batch_id: "batch-1",
      item_key: "video-1",
      status: "running",
      error_code: null,
      created_at: "2026-12-21T08:00:00Z",
    };
    vi.mocked(api.listInspirationIngestJobs)
      .mockResolvedValueOnce(InspirationIngestJobsSchema.parse({ jobs: [jobs] }))
      .mockResolvedValue(InspirationIngestJobsSchema.parse({ jobs: [{ ...jobs, status: "succeeded" }] }));
    renderWithQuery(
      <>
        <InspirationIngestControl workspaceId="ws-1" isAdmin={false} />
        <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />
      </>,
    );

    await vi.waitFor(() => {
      expect(api.listInspirationIngestJobs).toHaveBeenCalledTimes(1);
      expect(api.listInspirationItems).toHaveBeenCalledTimes(1);
      expect(api.getInspirationStatus).toHaveBeenCalledTimes(1);
    });
    await vi.advanceTimersByTimeAsync(2_100);
    await vi.waitFor(() => {
      expect(api.listInspirationItems).toHaveBeenCalledTimes(2);
      expect(api.getInspirationStatus).toHaveBeenCalledTimes(2);
    });
    expect(vi.mocked(api.listInspirationIngestJobs).mock.calls.length).toBeGreaterThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(0);
    const settledJobCalls = vi.mocked(api.listInspirationIngestJobs).mock.calls.length;
    await vi.advanceTimersByTimeAsync(6_000);

    expect(api.listInspirationIngestJobs).toHaveBeenCalledTimes(settledJobCalls);
  });

  it("uses the localized queue fallback for a proxy configuration error", async () => {
    vi.mocked(api.listInspirationIngestJobs).mockRejectedValue(new ApiError(
      "inspiration is not configured",
      403,
      "Forbidden",
      { code: "inspiration_not_configured", error: "inspiration is not configured" },
    ));
    renderWithQuery(<InspirationIngestControl workspaceId="ws-1" isAdmin={false} />);

    await userEvent.setup().click(screen.getByRole("button", { name: "入库队列" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("任务加载失败");
    expect(screen.queryByText("inspiration is not configured")).not.toBeInTheDocument();
  });

  it("shows a rejection reason in the queue and dismisses only closed records", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getMyInspirationSubmissions).mockResolvedValue(InspirationSubmissionListSchema.parse({
      my_pending_count: 1,
      items: [
        { record_key: "concept:rhythm", concept_id: "rhythm", title: "节奏", state: "rejected", reject_reason: "概念重名" },
        { record_key: "concept:balance", concept_id: "balance", title: "平衡", state: "pending", reject_reason: "" },
      ],
    }));
    renderWithQuery(<InspirationIngestControl workspaceId="ws-1" isAdmin={false} />);

    await user.click(screen.getByRole("button", { name: "入库队列" }));
    expect(await screen.findByText("概念重名")).toBeInTheDocument();
    const dismissButtons = screen.getAllByRole("button", { name: "清除记录" });
    expect(dismissButtons).toHaveLength(1);
    await user.click(dismissButtons[0]!);

    await waitFor(() => expect(api.dismissMyInspirationSubmissions).toHaveBeenCalledWith("ws-1", {
      record_keys: ["concept:rhythm"],
    }));
  });

  it.each([
    { admin: true, scope: "all" },
    { admin: false, scope: "mine" },
  ])("uses the $scope queue and submits real share text", async ({ admin, scope }) => {
    const user = userEvent.setup();
    renderWithQuery(<InspirationIngestControl workspaceId="ws-1" isAdmin={admin} />);

    await user.click(screen.getByRole("button", { name: "入库队列" }));
    expect(await screen.findAllByText("入库条目")).not.toHaveLength(0);
    expect(api.listInspirationIngestJobs).toHaveBeenCalledWith("ws-1", scope);

    fireEvent.change(screen.getByLabelText("粘贴链接或分享文本入库"), {
      target: { value: "【分享】https://example.com/video" },
    });
    await user.click(screen.getByRole("button", { name: "入库" }));
    await waitFor(() => expect(api.ingestInspiration).toHaveBeenCalledWith(
      "ws-1",
      "【分享】https://example.com/video",
    ));
  });
});

describe("InspirationGallery", () => {
  it("uses the localized gallery fallback for a proxy 403", async () => {
    vi.mocked(api.listInspirationItems).mockRejectedValue(
      new ApiError("Forbidden", 403, "Forbidden", { error: "Forbidden" }),
    );
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("灵感列表暂时无法获取，请检查网络后重试。");
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });

  it("continues past the first 40 items without duplicating accumulated pages", async () => {
    const firstPage = Array.from({ length: 40 }, (_, index) => card(`video-${index + 1}`, `条目 ${index + 1}`));
    vi.mocked(api.listInspirationItems).mockImplementation(async (_workspaceId, params = {}) => InspirationItemListSchema.parse({
      total: 41,
      items: params.offset === 40 ? [card("video-41", "条目 41")] : firstPage,
    }));
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );

    await userEvent.setup().click(await screen.findByRole("button", { name: "加载更多" }));

    expect(await screen.findByText("条目 41")).toBeInTheDocument();
    expect(screen.getAllByText("条目 41")).toHaveLength(1);
    expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({ offset: 40, limit: 40 }));
    expect(screen.queryByRole("button", { name: "加载更多" })).not.toBeInTheDocument();
  });

  it("debounces rapid searches and clears the query immediately", async () => {
    vi.useFakeTimers();
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );
    await vi.waitFor(() => expect(api.listInspirationItems).toHaveBeenCalledTimes(1));
    vi.mocked(api.listInspirationItems).mockClear();
    const input = screen.getByLabelText("检索已上架灵感");

    fireEvent.change(input, { target: { value: "镜" } });
    fireEvent.change(input, { target: { value: "镜头" } });
    fireEvent.change(input, { target: { value: "镜头节奏" } });
    await vi.advanceTimersByTimeAsync(299);
    expect(api.listInspirationItems).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(api.listInspirationItems).toHaveBeenCalledTimes(1));
    expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({ q: "镜头节奏", offset: 0 }));

    fireEvent.click(within(screen.getByRole("search")).getByRole("button", { name: "清空搜索" }));
    await vi.waitFor(() => expect(api.listInspirationItems).toHaveBeenCalledTimes(2));
    expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({ q: undefined, offset: 0 }));
    await vi.advanceTimersByTimeAsync(600);
    expect(api.listInspirationItems).toHaveBeenCalledTimes(2);
  });

  it.each(["图文帖子", "技法经验"])("offers a reset in the toolbar and empty state for just %s", async (filter) => {
    const user = userEvent.setup();
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );
    const button = screen.getByRole("button", { name: filter });
    await user.click(button);
    expect(await screen.findByText(zhHansInspiration.gallery.empty_filtered_description)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "清除筛选" })).toHaveLength(2);
    const empty = within(screen.getByRole("status"));
    expect(empty.queryByRole("button", { name: "清空搜索" })).not.toBeInTheDocument();
    await user.click(empty.getByRole("button", { name: "清除筛选" }));
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: "清除筛选" })).not.toBeInTheDocument();
    expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({
      content_type: undefined, purpose: undefined, offset: 0,
    }));
  });

  it("clears both filters in one request and lets the user clear the search separately", async () => {
    vi.useFakeTimers();
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );
    await vi.waitFor(() => expect(api.listInspirationItems).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "图文帖子" }));
    await vi.waitFor(() => expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({ content_type: "post" })));
    fireEvent.click(screen.getByRole("button", { name: "技法经验" }));
    fireEvent.change(screen.getByLabelText("检索已上架灵感"), { target: { value: "磁暴" } });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({ content_type: "post", purpose: "technique", q: "磁暴" })));
    vi.mocked(api.listInspirationItems).mockClear();
    const empty = await vi.waitFor(() => within(screen.getByRole("status")));
    expect(empty.getByRole("button", { name: "清空搜索" })).toBeInTheDocument();
    fireEvent.click(empty.getByRole("button", { name: "清除筛选" }));

    await vi.waitFor(() => expect(api.listInspirationItems).toHaveBeenCalledTimes(1));
    expect(api.listInspirationItems).toHaveBeenCalledWith("ws-1", expect.objectContaining({ content_type: undefined, purpose: undefined, q: "磁暴", offset: 0 }));
    await vi.advanceTimersByTimeAsync(600);
    expect(api.listInspirationItems).toHaveBeenCalledTimes(1);
    const searchOnly = within(screen.getByRole("status"));
    expect(screen.queryByRole("button", { name: "清除筛选" })).not.toBeInTheDocument();
    fireEvent.click(searchOnly.getByRole("button", { name: "清空搜索" }));
    expect(screen.getByLabelText("检索已上架灵感")).toHaveValue("");
    await vi.waitFor(() => expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({ q: undefined })));
  });

  it("does not reselect a pending cached query after clearing and immediately retyping", async () => {
    const client = createQueryClient();
    const first = { ...card("video-1", "甲命中"), anchor: "video-1@2000-3000" };
    const second = { ...card("video-1", "乙方命中"), anchor: "video-1@12500-17500:L13-27" };
    const firstKey = [...inspirationKeys.items("ws-1"), "gallery", null, "all", undefined, "甲"];
    client.setQueryData(firstKey, { pages: [InspirationItemListSchema.parse({ total: 1, items: [first] })], pageParams: [0] });
    await client.invalidateQueries({ queryKey: firstKey, refetchType: "none" });
    const firstResponse = Promise.withResolvers<{ total: number; items: InspirationCard[] }>();
    const calls: Array<string | undefined> = [];
    let firstSignal: AbortSignal | undefined;
    vi.mocked(api.listInspirationItems).mockImplementation((_workspaceId, params = {}) => {
      calls.push(params.q);
      if (params.q === "甲") {
        firstSignal = params.signal;
        return firstResponse.promise;
      }
      return Promise.resolve(InspirationItemListSchema.parse({ total: params.q === "乙方" ? 1 : 0, items: params.q === "乙方" ? [second] : [] }));
    });
    vi.useFakeTimers();
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
      client,
    );
    await vi.waitFor(() => expect(api.listInspirationItems).toHaveBeenCalledTimes(1));
    calls.length = 0;
    const input = screen.getByLabelText("检索已上架灵感");

    fireEvent.change(input, { target: { value: "甲" } });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(calls).toEqual(["甲"]));
    expect(firstSignal?.aborted).toBe(false);
    expect(screen.getByRole("button", { name: "播放视频切片：甲命中" })).toBeInTheDocument();

    fireEvent.click(within(screen.getByRole("search")).getByRole("button", { name: "清空搜索" }));
    await vi.waitFor(() => expect(firstSignal?.aborted).toBe(true));
    await vi.waitFor(() => expect(calls).toEqual(["甲", undefined]));
    expect(screen.queryByRole("button", { name: "播放视频切片：甲命中" })).not.toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(100);
    fireEvent.change(input, { target: { value: "乙" } });
    await vi.advanceTimersByTimeAsync(50);
    fireEvent.change(input, { target: { value: "乙方" } });
    await vi.advanceTimersByTimeAsync(299);
    expect(calls).toEqual(["甲", undefined]);
    expect(screen.queryByRole("button", { name: "播放视频切片：甲命中" })).not.toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(calls).toEqual(["甲", undefined, "乙方"]));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "播放视频切片：乙方命中" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "播放视频切片：乙方命中" }));
    expect(openItem).toHaveBeenCalledWith(expect.objectContaining({
      slice: { start_seconds: 12.5, end_seconds: 17.5, preferred_media: "video" },
    }), { autoplay: true, list: [expect.objectContaining({ slice: expect.any(Object) })] });
    client.clear();
  });

  it("does not expose stale anchors or an empty state while a search is pending", async () => {
    vi.useFakeTimers();
    const first = { ...card("video-1", "甲命中"), anchor: "video-1@2000-3000" };
    const second = { ...card("video-1", "乙命中"), anchor: "video-1@12500-17500:L13-27" };
    const secondResponse = Promise.withResolvers<{ total: number; items: InspirationCard[] }>();
    vi.mocked(api.listInspirationItems).mockImplementation((_workspaceId, params = {}) => {
      if (params.q === "乙") return secondResponse.promise;
      return Promise.resolve(InspirationItemListSchema.parse({ total: params.q === "甲" ? 1 : 0, items: params.q === "甲" ? [first] : [] }));
    });
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );
    const input = screen.getByLabelText("检索已上架灵感");
    fireEvent.change(input, { target: { value: "甲" } });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "播放视频切片：甲命中" })).toBeInTheDocument());

    fireEvent.change(input, { target: { value: "乙" } });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({ q: "乙" })));
    expect(screen.queryByRole("button", { name: "播放视频切片：甲命中" })).not.toBeInTheDocument();
    expect(screen.queryByText("没有符合条件的灵感")).not.toBeInTheDocument();
    expect(screen.getByLabelText("正在加载灵感")).toBeInTheDocument();

    secondResponse.resolve(InspirationItemListSchema.parse({ total: 1, items: [second] }));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "播放视频切片：乙命中" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "播放视频切片：乙命中" }));
    expect(openItem).toHaveBeenCalledWith(expect.objectContaining({
      slice: { start_seconds: 12.5, end_seconds: 17.5, preferred_media: "video" },
    }), { autoplay: true, list: [expect.objectContaining({ slice: expect.any(Object) })] });
  });

  it("opens a video search hit at its transcript anchor", async () => {
    const hit = { ...card("video-1", "命中视频"), anchor: "video-1@12500-17500:L2-3" };
    vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({ total: 1, items: [hit] }));
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "播放视频切片：命中视频" }));

    expect(openItem).toHaveBeenCalledWith(expect.objectContaining({
      slice: { start_seconds: 12.5, end_seconds: 17.5, preferred_media: "video" },
    }), { autoplay: true, list: [expect.objectContaining({ slice: expect.any(Object) })] });
  });

  it.each([
    "video-1@12500-12500",
    "video-1@12500-12500:L13-27",
  ])("opens an equal-time video hit at 12.5 seconds: %s", async (anchor) => {
    const hit = { ...card("video-1", "同刻字幕"), anchor };
    vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({ total: 1, items: [hit] }));
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "播放视频切片：同刻字幕" }));

    expect(openItem).toHaveBeenCalledWith(expect.objectContaining({
      slice: { start_seconds: 12.5, end_seconds: 90, preferred_media: "video" },
    }), { autoplay: true, list: [expect.objectContaining({ slice: expect.any(Object) })] });
  });

  it("opens a post search hit at its highlighted paragraph", async () => {
    const hit: InspirationCard = {
      ...card("post-1", "命中图文"),
      content_type: "post",
      slice: null,
      post: { highlight_paragraph: 0, page_count: 3, aspect_ratio: "3:4" },
      anchor: "post-1#p2",
    };
    vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({ total: 1, items: [hit] }));
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "查看图文：命中图文" }));

    expect(openItem).toHaveBeenCalledWith(expect.objectContaining({
      post: expect.objectContaining({ highlight_paragraph: 2 }),
    }), { autoplay: false, list: [expect.objectContaining({ post: expect.objectContaining({ highlight_paragraph: 2 }) })] });
  });

  it("starts a fresh offset-zero query when category and content filters change", async () => {
    vi.mocked(api.listInspirationItems).mockImplementation(async (_workspaceId, params = {}) => {
      if (params.content_type === "post") return InspirationItemListSchema.parse({ total: 1, items: [card("post-1", "图文条目")] });
      if (params.category === "美术") return InspirationItemListSchema.parse({ total: 1, items: [card("art-1", "分类条目")] });
      return InspirationItemListSchema.parse({ total: 1, items: [card("all-1", "全部条目")] });
    });
    renderWithQuery(
      <InspirationGallery
        workspaceId="ws-1"
        categories={[{ id: "art", path: "美术", parent: null, hue: 20 }]}
        isAdmin={false}
        onOpenReview={vi.fn()}
        onFocusChange={vi.fn()}
      />,
    );

    expect(await screen.findByText("全部条目")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "美术" }));
    expect(await screen.findByText("分类条目")).toBeInTheDocument();
    expect(screen.queryByText("全部条目")).not.toBeInTheDocument();
    expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({ category: "美术", offset: 0 }));

    await userEvent.setup().click(screen.getByRole("button", { name: "图文帖子" }));
    expect(await screen.findByText("图文条目")).toBeInTheDocument();
    expect(screen.queryByText("分类条目")).not.toBeInTheDocument();
    expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({ category: "美术", content_type: "post", offset: 0 }));
  });
});

describe("InspirationReview", () => {
  it("approves and rejects concept proposals with a quick reason", async () => {
    const user = userEvent.setup();
    const concept = (conceptId: string, title: string): InspirationReviewItem => InspirationReviewItemSchema.parse({
      review_id: `concept:${conceptId}`,
      kind: "concept",
      concept: {
        concept_id: conceptId,
        title,
        category: "美术 / 构图",
        status: "proposed",
        format_version: 1,
        related_concepts: [],
        proposed_by: { user_id: "member-1", name: "成员", reason: "补齐术语" },
        definition: `${title}定义`,
        scenarios: [],
      },
    });
    vi.mocked(api.getInspirationReview).mockResolvedValue(InspirationReviewSchema.parse({
      total: 2,
      items: [concept("rhythm", "节奏"), concept("composition", "构图")],
    }));
    renderWithQuery(<InspirationReview workspaceId="ws-1" />);

    expect(await screen.findAllByText("提案人 成员 · 补齐术语")).toHaveLength(2);
    await user.click(await screen.findByRole("button", { name: "概念提案2" }));
    const approveRow = screen.getByRole("heading", { name: "提议概念\"节奏\"" }).closest("article") as HTMLElement;
    expect(approveRow.querySelector(".icon-book-open")).toBeInTheDocument();
    await user.click(within(approveRow).getByRole("button", { name: "同意概念" }));
    await waitFor(() => expect(api.decideInspirationReview).toHaveBeenCalledWith("ws-1", {
      review_id: "concept:rhythm",
      action: "approve",
    }));

    const rejectRow = screen.getByRole("heading", { name: "提议概念\"构图\"" }).closest("article") as HTMLElement;
    await user.click(within(rejectRow).getByRole("button", { name: "驳回" }));
    await user.click(within(rejectRow).getByRole("button", { name: "信息不足，请补充后重试" }));
    await user.click(within(rejectRow).getByRole("button", { name: "确认驳回" }));
    await waitFor(() => expect(api.decideInspirationReview).toHaveBeenCalledWith("ws-1", {
      review_id: "concept:composition",
      action: "reject",
      reject_reason: "信息不足，请补充后重试",
    }));
  });

  it("batches only uniquely categorized rows and leaves a mixed selection for explicit approval", async () => {
    const user = userEvent.setup();
    const eligible = InspirationReviewItemSchema.parse(contract.review_uncertain.items[0]);
    const explicit = InspirationReviewItemSchema.parse({
      ...contract.review_uncertain.items[0],
      review_id: "item:explicit",
      item: {
        ...contract.review_uncertain.items[0]!.item,
        item_key: "explicit",
        title: "需要明确归类",
        categories: ["设计/构图", "设计/光影"],
        category: "设计/构图",
      },
    });
    vi.mocked(api.getInspirationReview).mockResolvedValue(InspirationReviewSchema.parse({
      total: 2,
      items: [eligible, explicit],
    }));
    renderWithQuery(<InspirationReview workspaceId="ws-1" />);

    await user.click(await screen.findByRole("button", { name: "按 AI 首选批量确认（1）" }));
    await waitFor(() => expect(api.batchApproveInspirationReview).toHaveBeenCalledWith("ws-1", [eligible.review_id]));
    expect(api.batchApproveInspirationReview).not.toHaveBeenCalledWith("ws-1", expect.arrayContaining([explicit.review_id]));
    expect(api.batchApproveInspirationReview).toHaveBeenCalledTimes(1);
    expect(api.decideInspirationReview).not.toHaveBeenCalled();

    const toastOptions = toast.success.mock.calls[0]?.[1];
    toastOptions?.action?.onClick();
    await waitFor(() => expect(api.undoInspirationOperation).toHaveBeenCalledWith("ws-1", "batch-op"));

    const row = screen.getByRole("heading", { name: "需要明确归类" }).closest("article") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "确认归类" }));
    await waitFor(() => expect(api.decideInspirationReview).toHaveBeenCalledWith("ws-1", {
      review_id: "item:explicit",
      action: "reclassify",
      category: "设计/构图",
    }));
    expect(api.batchApproveInspirationReview).toHaveBeenCalledTimes(1);
  });

  it("localizes admin failures without losing readable KB errors or exposing 5xx details", async () => {
    const item = InspirationReviewItemSchema.parse(contract.review_uncertain.items[0]);
    vi.mocked(api.getInspirationReview).mockResolvedValue(InspirationReviewSchema.parse({ total: 1, items: [item] }));
    vi.mocked(api.batchApproveInspirationReview).mockRejectedValueOnce(
      new ApiError("Admins only", 403, "Forbidden", { code: "admin_required" }),
    );
    renderWithQuery(<InspirationReview workspaceId="ws-1" />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "按 AI 首选批量确认（1）" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("仅工作区管理员可以执行此操作");
    expect(screen.queryByText("Admins only")).not.toBeInTheDocument();

    vi.mocked(api.batchApproveInspirationReview).mockRejectedValueOnce(
      new ApiError("分类定义不完整", 400, "Bad Request", { code: "invalid_category", message: "分类定义不完整" }),
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "按 AI 首选批量确认（1）" }));
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith("分类定义不完整"));

    vi.mocked(api.batchApproveInspirationReview).mockRejectedValueOnce(new ApiError("Bad Request", 400, "Bad Request"));
    await userEvent.setup().click(screen.getByRole("button", { name: "按 AI 首选批量确认（1）" }));
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith("批量确认失败，请刷新后重试"));

    vi.mocked(api.batchApproveInspirationReview).mockRejectedValueOnce(new ApiError("", 422, "Unprocessable Entity"));
    await userEvent.setup().click(screen.getByRole("button", { name: "按 AI 首选批量确认（1）" }));
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith("批量确认失败，请刷新后重试"));

    vi.mocked(api.batchApproveInspirationReview).mockRejectedValueOnce(new ApiError("pgx secret detail", 500, "Internal Server Error"));
    await userEvent.setup().click(screen.getByRole("button", { name: "按 AI 首选批量确认（1）" }));
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith("批量确认失败，请刷新后重试"));
    expect(screen.queryByText("pgx secret detail")).not.toBeInTheDocument();
  });

  it("excludes a human-corrected row from AI top-choice batch approval", async () => {
    vi.mocked(api.getInspirationReview).mockResolvedValue(InspirationReviewSchema.parse({
      total: 1,
      items: [{
        review_id: "item:v",
        kind: "uncertain",
        item: card("v", "Example"),
        candidates: [{ category: "A", score: 0.6 }, { category: "B", score: 0.4 }],
      }],
    }));
    renderWithQuery(<InspirationReview workspaceId="ws-1" />);

    fireEvent.click((await screen.findByText("B")).closest("button")!);

    expect(screen.queryByRole("button", { name: "按 AI 首选批量确认（1）" })).not.toBeInTheDocument();
    expect(api.batchApproveInspirationReview).not.toHaveBeenCalledWith("ws-1", ["item:v"]);
  });

  it.each([
    { sample: {}, slice: null, label: "整条视频 · 0:20" },
    { sample: { start_seconds: null, end_seconds: null, preferred_media: "audio" }, slice: null, label: "整条视频的音频 · 0:20" },
    { sample: { start_seconds: 0 }, slice: null, label: "申请片段 0–20.4 秒 · 视频切片" },
    {
      sample: {},
      slice: { start_seconds: 1.234, end_seconds: 8.765, preferred_media: "audio" },
      label: "申请片段 1.2–8.8 秒 · 音频切片",
    },
  ])("displays the requested video range as $label", async ({ sample, slice, label }) => {
    const mount = contract.review_mount.items[0]!;
    const baseSample = { ...mount.sample, start_seconds: undefined, end_seconds: undefined, preferred_media: undefined };
    vi.mocked(api.getInspirationReview).mockResolvedValue(InspirationReviewSchema.parse({
      total: 1,
      items: [{ ...mount, sample: { ...baseSample, ...sample }, item: { ...mount.item, slice } }],
    }));
    renderWithQuery(<InspirationReview workspaceId="ws-1" />);

    expect(await screen.findByText(label)).toBeInTheDocument();
  });

  it("renders null scores and heterogeneous records, and approves a corrected category", async () => {
    const user = userEvent.setup();
    const reviewItem: InspirationReviewItem = InspirationReviewItemSchema.parse({
      review_id: "item:video-1",
      kind: "uncertain",
      item: card("video-1", "待审批视频"),
      candidates: [
        { category: "美术 / 构图", score: null, evidence: "主体居中且留白一致" },
        { category: "美术 / 光影", score: 0.42 },
      ],
      pending_reason: "no_fit",
    });
    const evidence = card("video-2", "证据条目");
    const mountItem = { ...card("video-3", "挂载视频"), slice: null, submitted_by: { user_id: "u", name: "上传者", via: "web" } };
    vi.mocked(api.getInspirationReview).mockResolvedValue(InspirationReviewSchema.parse({
      total: 3,
      items: [
        reviewItem,
        {
          review_id: "catprop:new",
          kind: "newcat",
          category: "美术 / 新分类",
          description: "新分类说明",
          reason: "现有分类无法覆盖",
          evidence: ["两条内容有共同结构"],
          evidence_items: [evidence],
        },
        {
          review_id: "mount:concept-1:video-3",
          kind: "mount",
          concept: {
            concept_id: "concept-1",
            title: "构图",
            category: "美术 / 构图",
            status: "active",
            format_version: 1,
            related_concepts: [],
            proposed_by: null,
            definition: "构图定义",
            scenarios: [],
          },
          sample: {
            item_key: "video-3",
            note: "挂载说明",
            start_seconds: 1,
            end_seconds: 20,
            highlight_paragraph: null,
            added_by_type: "ai",
            added_by_id: "ai",
            added_by_name: "AI",
            state: "pending",
            requested_at: "2026-12-21T08:00:00Z",
            decided_by_id: null,
            decided_at: null,
            reject_reason: "",
          },
          item: mountItem,
        },
      ],
    }));
    renderWithQuery(<InspirationReview workspaceId="ws-1" />);

    const nullScore = await screen.findByRole("button", { name: "美术 / 构图" });
    expect(nullScore).not.toHaveTextContent("NaN");
    expect(screen.getByText("新分类说明")).toBeInTheDocument();
    expect(screen.getByText("挂载说明")).toBeInTheDocument();
    expect(screen.getByText("提案人 AI")).toBeInTheDocument();
    expect(screen.queryByText("提交人 上传者")).not.toBeInTheDocument();
    expect(screen.getByText("现有分类都不合适，请确认或改选分类。")).toBeInTheDocument();
    expect(screen.getByText("美术 / 构图：主体居中且留白一致")).toBeInTheDocument();
    expect(screen.getByText("申请片段 1–20 秒 · 视频切片")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "预览 挂载视频" }));
    const mounted = expect.objectContaining({ slice: expect.objectContaining({ start_seconds: 1, end_seconds: 20 }) });
    const list = [expect.objectContaining({ title: "待审批视频" }), evidence, mounted];
    expect(openItem).toHaveBeenCalledWith(mounted, { list });
    await user.click(screen.getByRole("button", { name: "证据条目" }));
    expect(openItem).toHaveBeenCalledWith(evidence, { list });

    const row = screen.getByRole("heading", { name: "待审批视频" }).closest("article") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "美术 / 光影42%" }));
    await user.click(within(row).getByRole("button", { name: "确认归类" }));
    await waitFor(() => expect(api.decideInspirationReview).toHaveBeenCalledWith("ws-1", {
      review_id: "item:video-1",
      action: "reclassify",
      category: "美术 / 光影",
    }));

    const categoryRow = screen.getByRole("heading", { name: "新建分类\"美术 / 新分类\"" }).closest("article") as HTMLElement;
    expect(categoryRow.querySelector(".icon-folder-plus")).toBeInTheDocument();
    await user.selectOptions(within(categoryRow).getByLabelText("也可以不新建，改入已有分类："), "美术 / 构图");
    expect(within(categoryRow).queryByText("同意后将这 1 条移入新分类")).not.toBeInTheDocument();
    expect(within(categoryRow).getByText("不会创建新分类，相关内容将改入所选的已有分类。")).toBeInTheDocument();
    await user.click(within(categoryRow).getByRole("button", { name: "确认改入已有分类" }));
    await waitFor(() => expect(api.decideInspirationReview).toHaveBeenCalledWith("ws-1", {
      review_id: "catprop:new",
      action: "reclassify",
      category: "美术 / 构图",
    }));
  });
});

describe("InspirationSubmissions", () => {
  it("shows a rejected concept proposal as text and dismisses its closed record", async () => {
    const user = userEvent.setup();
    const onOpenConcept = vi.fn();
    vi.mocked(api.getMyInspirationSubmissions).mockResolvedValue(InspirationSubmissionListSchema.parse({
      my_pending_count: 0,
      items: [{
        record_key: "concept:rhythm",
        concept_id: "rhythm",
        title: "节奏",
        state: "rejected",
        reject_reason: "概念重名",
      }],
    }));
    renderWithQuery(<InspirationSubmissions workspaceId="ws-1" onOpenConcept={onOpenConcept} />);

    expect(await screen.findByText("申请概念\"节奏\"")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "申请概念\"节奏\"" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("申请概念\"节奏\""));
    expect(onOpenConcept).not.toHaveBeenCalled();
    expect(screen.getByText("概念重名")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "清除记录" }));
    await waitFor(() => expect(api.dismissMyInspirationSubmissions).toHaveBeenCalledWith("ws-1", {
      record_keys: ["concept:rhythm"],
    }));
  });

  it("uses readable concept titles and opens visible approved concepts and approved or rejected mounts", async () => {
    const onOpenConcept = vi.fn();
    vi.mocked(api.getInspirationStatus).mockResolvedValue(InspirationStatusSchema.parse({
      ...contract.status_ok,
      concepts: [{ concept_id: "rhythm", title: "节奏", category: "设计", status: "active" }],
    }));
    vi.mocked(api.getMyInspirationSubmissions).mockResolvedValue(InspirationSubmissionListSchema.parse({
      my_pending_count: 0,
      items: [
        { record_key: "concept:rhythm", concept_id: "rhythm", title: "节奏", state: "ok", reject_reason: "" },
        {
          record_key: "mount:rhythm:video-2",
          concept_id: "rhythm",
          concept_title: "节奏",
          title: "原始条目",
          item_key: "video-2",
          note: "挂载说明",
          start_seconds: 1,
          end_seconds: 20,
          preferred_media: "video",
          highlight_paragraph: null,
          added_by_type: "member",
          added_by_id: "me",
          added_by_name: "我",
          state: "ok",
          requested_at: "2026-12-21T08:00:00Z",
          decided_by_id: "admin",
          decided_at: "2026-12-21T09:00:00Z",
          reject_reason: "",
        },
        {
          record_key: "mount:rhythm:video-3",
          concept_id: "rhythm",
          concept_title: "节奏",
          title: "被驳回的挂载",
          item_key: "video-3",
          note: "仍需保留记录",
          start_seconds: 2,
          end_seconds: 12,
          preferred_media: "video",
          highlight_paragraph: null,
          added_by_type: "member",
          added_by_id: "me",
          added_by_name: "我",
          state: "rejected",
          requested_at: "2026-12-21T08:00:00Z",
          decided_by_id: "admin",
          decided_at: "2026-12-21T09:00:00Z",
          reject_reason: "片段不准确",
        },
      ],
    }));
    renderWithQuery(<InspirationSubmissions workspaceId="ws-1" onOpenConcept={onOpenConcept} />);

    const titles = await screen.findAllByRole("button", { name: "节奏" });
    expect(titles).toHaveLength(3);
    for (const title of titles) await userEvent.setup().click(title);
    expect(onOpenConcept).toHaveBeenCalledTimes(3);
    expect(onOpenConcept).toHaveBeenCalledWith("rhythm");
    expect(screen.getAllByText("申请挂载到\"节奏\"")).toHaveLength(2);
    expect(screen.getByRole("heading", { name: "原始条目" })).toBeInTheDocument();
  });

  it("localizes an admin rejection when clearing queue records", async () => {
    vi.mocked(api.dismissMyInspirationSubmissions).mockRejectedValue(
      new ApiError("Admins only", 403, "Forbidden", { code: "admin_required" }),
    );
    renderWithQuery(<InspirationSubmissions workspaceId="ws-1" onOpenConcept={vi.fn()} />);

    await userEvent.setup().click(await screen.findByRole("button", { name: "清除记录" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("仅工作区管理员可以执行此操作");
    expect(toast.error).toHaveBeenCalledWith("仅工作区管理员可以执行此操作。");
    expect(screen.queryByText("Admins only")).not.toBeInTheDocument();
  });

  it("distinguishes ingest and mount records and reports an invalid undo", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getMyInspirationSubmissions).mockResolvedValue(InspirationSubmissionListSchema.parse({
      my_pending_count: 0,
      items: [
        { record_key: "ingest:video-1", state: "ok", item: card("video-1", "入库条目"), reject_reason: "" },
        {
          record_key: "mount:concept-1:video-2",
          concept_id: "concept-1",
          concept_title: "构图概念",
          title: "挂载条目",
          item_key: "video-2",
          note: "挂载补充说明",
          start_seconds: 1,
          end_seconds: 20,
          highlight_paragraph: null,
          added_by_type: "member",
          added_by_id: "me",
          added_by_name: "我",
          state: "rejected",
          requested_at: "2026-12-21T08:00:00Z",
          decided_by_id: "admin",
          decided_at: "2026-12-21T09:00:00Z",
          reject_reason: "挂载说明不足",
        },
      ],
    }));
    vi.mocked(api.undoInspirationOperation).mockRejectedValue(new Error("undo_not_latest"));
    renderWithQuery(<InspirationSubmissions workspaceId="ws-1" onOpenConcept={vi.fn()} />);

    expect(await screen.findByText("入库条目")).toBeInTheDocument();
    expect(screen.getByText("挂载补充说明")).toBeInTheDocument();
    expect(screen.getByText("挂载说明不足")).toBeInTheDocument();

    const mountRow = screen.getByRole("heading", { name: "挂载条目" }).closest("article") as HTMLElement;
    expect(within(mountRow).getByText("构图概念")).toBeInTheDocument();
    expect(within(mountRow).queryByRole("button", { name: "构图概念" })).not.toBeInTheDocument();
    await user.click(within(mountRow).getByRole("button", { name: "清除记录" }));
    const undoButton = await screen.findByRole("button", { name: "撤销上一步" });
    await user.click(undoButton);

    expect(await screen.findByRole("alert")).toHaveTextContent("撤销失败，只能撤销最近一步且内容未变化的操作");
    expect(api.undoInspirationOperation).toHaveBeenCalledWith("ws-1", "dismiss-op");
    expect(toast.error).toHaveBeenCalledWith("撤销失败，只能撤销最近一步且内容未变化的操作");
  });
});

describe("InspirationChat", () => {
  const managementAgent = InspirationManagementAgentSchema.parse({
    agent_id: "agent-1",
    agent: { id: "agent-1", name: "KB Agent", avatar_url: null },
    caller: { user_id: "user-1", name: "User", role: "member" },
  });

  beforeEach(() => {
    registerAuthStore(createAuthStore({ api, storage: localStorage, cookieAuth: true }));
    registerChatStore(createChatStore({ storage: localStorage }));
  });

  function chat(workspaceId: string, review = false) {
    return <InspirationChat
      workspaceId={workspaceId}
      managementAgent={managementAgent}
      isAdmin={review}
      focus={{ view: review ? "review" : "gallery" }}
      onOpenConcept={vi.fn()}
      onRequestAgentPicker={vi.fn()}
    />;
  }

  it.each([true, false])("keeps the docked edge fixed when resizing (review=%s)", (review) => {
    localStorage.setItem("inspiration-chat:ws-1:window", JSON.stringify({
      x: 600, y: 40, width: 380, height: 600, moved: true,
    }));
    renderWithQuery(chat("ws-1", review));
    const launcher = screen.getByRole("button", { name: "打开与KB Agent的对话" });
    expect(launcher.parentElement).toHaveClass(review ? "left-5" : "right-5");
    fireEvent.click(launcher);
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveStyle({ left: review ? "20px" : "600px" });
    expect(dialog).toHaveClass("@container", "flex-col");
    expect(dialog.querySelector('[data-mc="chat-input"]')?.parentElement?.parentElement).toBe(dialog);
    const width = parseFloat(dialog.style.width);
    const dockEdge = () => parseFloat(dialog.style.left) + (review ? 0 : parseFloat(dialog.style.width));
    const before = dockEdge();
    fireEvent.keyDown(screen.getByRole("button", { name: "调整对话窗口大小，使用方向键" }), { key: "ArrowRight" });
    expect(dialog).toHaveStyle({ width: `${width + 16}px` });
    expect(dockEdge()).toBe(before);
  });

  async function submitDraft() {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    useChatStore.getState().setInputDraft("inspiration-chat:ws-1", "hello");
    const user = userEvent.setup();
    renderWithQuery(chat("ws-1"));
    await user.click(screen.getByRole("button", { name: "打开与KB Agent的对话" }));
    await waitFor(() => expect(document.querySelector(".tiptap")).toHaveTextContent("hello"));
    await user.click(screen.getByRole("button", { name: "发送" }));
    return user;
  }

  it("keeps the unsent draft when stopped during session creation", async () => {
    const session = Promise.withResolvers<{ id: string }>();
    vi.mocked(api.createChatSession, { partial: true }).mockReturnValueOnce(session.promise);
    const user = await submitDraft();
    await user.click(await screen.findByRole("button", { name: "停止" }));
    session.resolve({ id: "session" });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    expect(api.sendChatMessage).not.toHaveBeenCalled();
    expect(document.querySelector(".tiptap")?.textContent).toBe("hello");
  });

  it.each(["running", "submitting"])("stops a turn (%s) and restores the draft without its focus marker", async (phase) => {
    const sent = { task_id: "task", message_id: "message", created_at: "2026-01-01T00:00:00Z" };
    const request = Promise.withResolvers<typeof sent>();
    const cancel = Promise.withResolvers<Partial<CancelTaskResponse>>();
    vi.mocked(api.sendChatMessage).mockReturnValueOnce(request.promise);
    vi.mocked(api.cancelTaskById, { partial: true }).mockReturnValueOnce(cancel.promise);
    const user = await submitDraft();
    await waitFor(() => expect(api.sendChatMessage).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.sendChatMessage).mock.calls[0]?.[1]).toBe('hello\n<!--kb-ctx:{"view":"gallery"}-->');
    if (phase === "running") {
      vi.mocked(api.getPendingChatTask).mockResolvedValueOnce({ task_id: "task", status: "running" });
      request.resolve(sent);
      await waitFor(() => expect(document.querySelector(".tiptap")?.textContent).toBe(""));
    }
    const stop = await screen.findByRole("button", { name: "停止" });
    if (phase === "running") {
      stop.focus();
      await user.keyboard("{Enter}");
    } else {
      await user.click(stop);
    }
    if (phase === "submitting") request.resolve(sent);
    await waitFor(() => expect(api.cancelTaskById).toHaveBeenCalledWith("task", { workspace: { workspaceId: "ws-1" } }));
    expect(document.querySelector(".tiptap [data-placeholder]")).toHaveAttribute("data-placeholder", "给 KB Agent 发消息...");
    expect(screen.getByRole("button", { name: "添加" })).toBeVisible();
    cancel.resolve({
      id: "task",
      cancelled_chat_message: {
        chat_session_id: "session", message_id: "message", restore_to_input: true,
        content: 'hello\n<!--kb-ctx:{"view":"gallery"}-->',
      },
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
    expect(document.querySelector(".tiptap")?.textContent).toBe("hello");
  });

  async function undoAndCollapse(user: UserEvent) {
    await user.click(screen.getByRole("button", { name: "打开与KB Agent的对话" }));
    await user.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "已撤销" })).toBeDisabled());
    await user.click(screen.getByRole("button", { name: "收起对话" }));
  }

  it("uses the localized undo fallback for a proxy 403", async () => {
    vi.mocked(api.undoInspirationOperation).mockRejectedValue(
      new ApiError("Forbidden", 403, "Forbidden", { error: "Forbidden" }),
    );
    const user = userEvent.setup();
    renderWithQuery(chat("ws-1"));

    await user.click(screen.getByRole("button", { name: "打开与KB Agent的对话" }));
    await user.click(screen.getByRole("button", { name: "撤销" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("撤销失败"));
    expect(toast.error).not.toHaveBeenCalledWith("Forbidden");
  });

  it("keeps the undone state after collapse and prevents duplicate undo", async () => {
    const user = userEvent.setup();
    renderWithQuery(chat("ws-1"));
    await undoAndCollapse(user);

    await user.click(screen.getByRole("button", { name: "打开与KB Agent的对话" }));
    expect(screen.getByRole("button", { name: "已撤销" })).toBeDisabled();
    expect(api.undoInspirationOperation).toHaveBeenCalledTimes(1);
  });

  it("keeps the undone state after collapse when storage is unavailable", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("storage disabled"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage disabled"); });
    const user = userEvent.setup();
    renderWithQuery(chat("ws-1"));
    await undoAndCollapse(user);

    await user.click(screen.getByRole("button", { name: "打开与KB Agent的对话" }));
    expect(screen.getByRole("button", { name: "已撤销" })).toBeDisabled();
    expect(api.undoInspirationOperation).toHaveBeenCalledTimes(1);
  });

  it("isolates undone operations by workspace", async () => {
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const view = renderWithQuery(chat("ws-1"), client);
    await user.click(screen.getByRole("button", { name: "打开与KB Agent的对话" }));
    await user.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "已撤销" })).toBeDisabled());

    view.rerender(
      <I18nProvider locale="zh-Hans" resources={getTestResources("zh-Hans")}>
        <QueryClientProvider client={client}>{chat("ws-2")}</QueryClientProvider>
      </I18nProvider>,
    );
    expect(screen.getByRole("button", { name: "撤销" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(api.undoInspirationOperation).toHaveBeenCalledWith("ws-2", "chat-op"));

    view.rerender(
      <I18nProvider locale="zh-Hans" resources={getTestResources("zh-Hans")}>
        <QueryClientProvider client={client}>{chat("ws-1")}</QueryClientProvider>
      </I18nProvider>,
    );
    expect(screen.getByRole("button", { name: "已撤销" })).toBeDisabled();
  });
});
