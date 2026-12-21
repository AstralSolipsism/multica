import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import zhHansInspiration from "../locales/zh-Hans/inspiration.json";
import { api, type InspirationCard, type InspirationReviewItem } from "@multica/core/api";
import type * as CoreApi from "@multica/core/api";
import type { ReactElement } from "react";
import { InspirationGallery } from "./gallery";
import { InspirationIngestControl } from "./ingest-control";
import { InspirationReview } from "./review";
import { InspirationSubmissions } from "./submissions";

const { openItem, toast } = vi.hoisted(() => ({
  openItem: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("sonner", () => ({ toast }));
vi.mock("./player", () => ({ useInspirationPlayer: () => ({ openItem }) }));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreApi>()),
  api: {
    getBaseUrl: vi.fn(() => ""),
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
  return {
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
  };
}

function renderWithQuery(ui: ReactElement, client = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
})) {
  return {
    client,
    ...render(
      <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
        <QueryClientProvider client={client}>{ui}</QueryClientProvider>
      </I18nProvider>,
    ),
  };
}

beforeEach(() => {
  vi.mocked(api.listInspirationItems).mockResolvedValue({ total: 0, items: [] });
  vi.mocked(api.listInspirationIngestJobs).mockResolvedValue({
    jobs: [{
      job_id: "job-1",
      batch_id: "batch-1",
      item_key: "video-1",
      status: "succeeded",
      error_code: null,
      created_at: "2026-12-21T08:00:00Z",
    }],
  });
  vi.mocked(api.getMyInspirationSubmissions).mockResolvedValue({
    my_pending_count: 0,
    items: [{ record_key: "ingest:video-1", state: "ok", item: card("video-1", "入库条目"), reject_reason: "" }],
  });
  vi.mocked(api.ingestInspiration).mockResolvedValue({
    batch_id: "batch-2",
    submissions: [{ status: "queued", job_id: "job-2", item_key: "video-2" }],
  });
  vi.mocked(api.getInspirationStatus).mockResolvedValue({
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
  });
  vi.mocked(api.decideInspirationReview).mockResolvedValue({ operation_id: "review-op" });
  vi.mocked(api.batchApproveInspirationReview).mockResolvedValue({ operation_id: "batch-op" });
  vi.mocked(api.dismissMyInspirationSubmissions).mockResolvedValue({ operation_id: "dismiss-op" });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("InspirationIngestControl", () => {
  it("refreshes open submissions when an active job reaches a terminal state", async () => {
    const jobs = {
      job_id: "job-1",
      batch_id: "batch-1",
      item_key: "video-1",
      status: "running",
      error_code: null,
      created_at: "2026-12-21T08:00:00Z",
    };
    vi.mocked(api.listInspirationIngestJobs)
      .mockResolvedValueOnce({ jobs: [jobs] })
      .mockResolvedValue({ jobs: [{ ...jobs, status: "succeeded" }] });
    const { client } = renderWithQuery(<InspirationIngestControl workspaceId="ws-1" isAdmin={false} />);

    await userEvent.setup().click(screen.getByRole("button", { name: "入库队列" }));
    await waitFor(() => expect(api.getMyInspirationSubmissions).toHaveBeenCalledTimes(1));
    await client.refetchQueries({ queryKey: ["inspiration", "ws-1", "jobs"] });

    expect(api.listInspirationIngestJobs).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(api.getMyInspirationSubmissions).toHaveBeenCalledTimes(2));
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
  it("continues past the first 100 items without duplicating accumulated pages", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => card(`video-${index + 1}`, `条目 ${index + 1}`));
    vi.mocked(api.listInspirationItems).mockImplementation(async (_workspaceId, params = {}) => ({
      total: 101,
      items: params.offset === 100 ? [card("video-101", "条目 101")] : firstPage,
    }));
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );

    await userEvent.setup().click(await screen.findByRole("button", { name: "加载更多" }));

    expect(await screen.findByText("条目 101")).toBeInTheDocument();
    expect(screen.getAllByText("条目 101")).toHaveLength(1);
    expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({ offset: 100, limit: 100 }));
    expect(screen.queryByRole("button", { name: "加载更多" })).not.toBeInTheDocument();
  });

  it("starts a fresh offset-zero query when category and content filters change", async () => {
    vi.mocked(api.listInspirationItems).mockImplementation(async (_workspaceId, params = {}) => {
      if (params.content_type === "post") return { total: 1, items: [card("post-1", "图文条目")] };
      if (params.category === "美术") return { total: 1, items: [card("art-1", "分类条目")] };
      return { total: 1, items: [card("all-1", "全部条目")] };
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
  it("excludes a human-corrected row from AI top-choice batch approval", async () => {
    vi.mocked(api.getInspirationReview).mockResolvedValue({
      total: 1,
      items: [{
        review_id: "item:v",
        kind: "uncertain",
        item: card("v", "Example"),
        candidates: [{ category: "A", score: 0.6 }, { category: "B", score: 0.4 }],
      }],
    });
    renderWithQuery(<InspirationReview workspaceId="ws-1" />);

    fireEvent.click((await screen.findByText("B")).closest("button")!);

    expect(screen.queryByRole("button", { name: "按 AI 首选批量确认（1）" })).not.toBeInTheDocument();
    expect(api.batchApproveInspirationReview).not.toHaveBeenCalledWith("ws-1", ["item:v"]);
  });

  it("renders null scores and heterogeneous records, and approves a corrected category", async () => {
    const user = userEvent.setup();
    const reviewItem: InspirationReviewItem = {
      review_id: "item:video-1",
      kind: "uncertain",
      item: card("video-1", "待审批视频"),
      candidates: [
        { category: "美术 / 构图", score: null },
        { category: "美术 / 光影", score: 0.42 },
      ],
      pending_reason: "两个分类都可能合适",
    };
    const evidence = card("video-2", "证据条目");
    const mountItem = card("video-3", "挂载视频");
    vi.mocked(api.getInspirationReview).mockResolvedValue({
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
            added_by_type: "member",
            added_by_id: "member-1",
            added_by_name: "成员",
            state: "pending",
            requested_at: "2026-12-21T08:00:00Z",
            decided_by_id: null,
            decided_at: null,
            reject_reason: "",
          },
          item: mountItem,
        },
      ],
    });
    renderWithQuery(<InspirationReview workspaceId="ws-1" />);

    const nullScore = await screen.findByRole("button", { name: "美术 / 构图" });
    expect(nullScore).not.toHaveTextContent("NaN");
    expect(screen.getByText("新分类说明")).toBeInTheDocument();
    expect(screen.getByText("挂载说明")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "证据条目" }));
    expect(openItem).toHaveBeenCalledWith(evidence);

    const row = screen.getByRole("heading", { name: "待审批视频" }).closest("article") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "美术 / 光影42%" }));
    await user.click(within(row).getByRole("button", { name: "确认归类" }));
    await waitFor(() => expect(api.decideInspirationReview).toHaveBeenCalledWith("ws-1", {
      review_id: "item:video-1",
      action: "reclassify",
      category: "美术 / 光影",
    }));
  });
});

describe("InspirationSubmissions", () => {
  it("distinguishes ingest and mount records and reports an invalid undo", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getMyInspirationSubmissions).mockResolvedValue({
      my_pending_count: 0,
      items: [
        { record_key: "ingest:video-1", state: "ok", item: card("video-1", "入库条目"), reject_reason: "" },
        {
          record_key: "mount:concept-1:video-2",
          concept_id: "concept-1",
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
    });
    vi.mocked(api.undoInspirationOperation).mockRejectedValue(new Error("undo_not_latest"));
    renderWithQuery(<InspirationSubmissions workspaceId="ws-1" />);

    expect(await screen.findByText("入库条目")).toBeInTheDocument();
    expect(screen.getByText("挂载补充说明")).toBeInTheDocument();
    expect(screen.getByText("挂载说明不足")).toBeInTheDocument();

    const mountRow = screen.getByText("挂载条目").closest("article") as HTMLElement;
    await user.click(within(mountRow).getByRole("button", { name: "清除记录" }));
    const undoButton = await screen.findByRole("button", { name: "撤销上一步" });
    await user.click(undoButton);

    expect(await screen.findByRole("alert")).toHaveTextContent("undo_not_latest");
    expect(api.undoInspirationOperation).toHaveBeenCalledWith("ws-1", "dismiss-op");
    expect(toast.error).toHaveBeenCalledWith("undo_not_latest");
  });
});
