import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { I18nProvider } from "@multica/core/i18n/react";
import {
  api,
  InspirationCardSchema,
  InspirationIngestJobsSchema,
  InspirationIngestResultSchema,
  InspirationItemDetailSchema,
  InspirationItemListSchema,
  InspirationStatusSchema,
  InspirationSubmissionListSchema,
  inspirationKeys,
} from "@multica/core/api";
import type * as CoreApi from "@multica/core/api";
import { patchInspirationPurposes } from "@multica/core/inspiration/purposes";
import zhHansInspiration from "../locales/zh-Hans/inspiration.json";
import contract from "../../core/api/__fixtures__/inspiration-contract.v1.json";
import { InspirationGallery } from "./gallery";
import { InspirationIngestControl } from "./ingest-control";
import { InspirationCover } from "./item-cover";

const { openItem, toast } = vi.hoisted(() => ({
  openItem: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("sonner", () => ({ toast }));
vi.mock("./player", () => ({ useInspirationPlayer: () => ({ openItem }) }));
vi.mock("@multica/core/paths", () => ({ useCurrentWorkspace: () => undefined }));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreApi>()),
  api: {
    getBaseUrl: vi.fn(() => "https://api.example.test"),
    ingestInspiration: vi.fn(),
    listInspirationItems: vi.fn(),
    listInspirationIngestJobs: vi.fn(),
    getInspirationItem: vi.fn(),
    getMyInspirationSubmissions: vi.fn(),
    getInspirationStatus: vi.fn(),
    dismissMyInspirationSubmissions: vi.fn(),
  },
}));

function renderWithQuery(
  ui: ReactElement,
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }),
) {
  return render(
    <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>
    </I18nProvider>,
  );
}

function renderControl() {
  return renderWithQuery(<InspirationIngestControl workspaceId="ws-1" isAdmin={false} />);
}

async function submit(value: string) {
  const user = userEvent.setup();
  const input = screen.getByLabelText("粘贴链接或分享文本入库");
  fireEvent.change(input, { target: { value } });
  await user.click(screen.getByRole("button", { name: "入库" }));
  return input;
}

beforeEach(() => {
  vi.mocked(api.listInspirationIngestJobs).mockResolvedValue(InspirationIngestJobsSchema.parse({ jobs: [] }));
  vi.mocked(api.getMyInspirationSubmissions).mockResolvedValue(
    InspirationSubmissionListSchema.parse(contract.my_submissions),
  );
  vi.mocked(api.ingestInspiration).mockResolvedValue(InspirationIngestResultSchema.parse(contract.ingest_queued));
  vi.mocked(api.getInspirationStatus).mockResolvedValue(InspirationStatusSchema.parse(contract.status_ok));
  vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({ total: 0, items: [] }));
  vi.mocked(api.getInspirationItem).mockResolvedValue(InspirationItemDetailSchema.parse(contract.item_video));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("InspirationIngestControl", () => {
  it("prefers job titles and renders Unix-second creation times in the local locale", async () => {
    const seconds = 1_767_225_600;
    const jobs = InspirationIngestJobsSchema.parse({
      jobs: [{ ...contract.jobs.jobs[1], title: "任务标题", created_at: seconds }],
    });
    const ingest = contract.my_submissions.items[0]!;
    if (!("item" in ingest)) throw new Error("ingest fixture is missing its item");
    const submissions = InspirationSubmissionListSchema.parse({
      ...contract.my_submissions,
      items: [{ ...ingest, item: { ...ingest.item, title: "提交标题" } }],
    });
    vi.mocked(api.listInspirationIngestJobs).mockResolvedValue(jobs);
    vi.mocked(api.getMyInspirationSubmissions).mockResolvedValue(submissions);
    const user = userEvent.setup();
    renderControl();
    await user.click(screen.getByRole("button", { name: "入库队列" }));

    const title = await screen.findByTitle("任务标题");
    const time = title.parentElement?.querySelector("time");
    expect(time).toHaveAttribute("datetime", new Date(seconds * 1_000).toISOString());
    expect(time).toHaveTextContent(new Date(seconds * 1_000).toLocaleString("zh-Hans"));
  });

  it("uses readable concept titles rather than concept ids in queued submissions", async () => {
    const user = userEvent.setup();
    renderControl();
    await user.click(screen.getByRole("button", { name: "入库队列" }));

    expect(await screen.findByText("挂载到 节奏")).toBeInTheDocument();
    expect(screen.getByText("申请概念\"节奏\"")).toBeInTheDocument();
    expect(screen.queryByText("rhythm")).not.toBeInTheDocument();
  });

  it("keeps failed input and explains unsupported image posts", async () => {
    vi.mocked(api.ingestInspiration).mockResolvedValue(InspirationIngestResultSchema.parse(contract.ingest_failed));
    renderControl();
    const input = await submit("图文分享 https://example.com/post");

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      "暂不支持图文内容入库，请改提交视频链接或分享文本。",
    ));
    expect(input).toHaveValue("图文分享 https://example.com/post");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("reports a paused source without claiming success or clearing input", async () => {
    vi.mocked(api.ingestInspiration).mockResolvedValue(InspirationIngestResultSchema.parse(contract.ingest_paused));
    renderControl();
    const input = await submit("https://example.com/risk-controlled");

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      "来源风控暂停，未创建入库任务；请稍后重试或更换来源。",
    ));
    expect(input).toHaveValue("https://example.com/risk-controlled");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("reports every mixed result and opens a duplicate through the existing player", async () => {
    const result = InspirationIngestResultSchema.parse({
      batch_id: contract.ingest_queued.batch_id,
      submissions: [
        ...contract.ingest_queued.submissions,
        ...contract.ingest_failed.submissions,
        ...contract.ingest_paused.submissions,
        ...contract.ingest_duplicate.submissions,
      ],
    });
    vi.mocked(api.ingestInspiration).mockResolvedValue(result);
    renderControl();
    const input = await submit("一批混合内容");

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("已提交 1 条入库请求"));
    expect(toast.error).toHaveBeenCalledWith("暂不支持图文内容入库，请改提交视频链接或分享文本。");
    expect(toast.warning).toHaveBeenCalledWith("来源风控暂停，未创建入库任务；请稍后重试或更换来源。");
    const duplicate = toast.warning.mock.calls.find(([message]) => message === "这条内容已在灵感库中。");
    const options = duplicate?.[1] as { action: { label: string; onClick: () => Promise<void> } } | undefined;
    expect(options?.action.label).toBe("打开已有条目");
    await options?.action.onClick();

    expect(api.getInspirationItem).toHaveBeenCalledWith("ws-1", "douyin", "7690497342344039707");
    expect(openItem).toHaveBeenCalledWith(InspirationItemDetailSchema.parse(contract.item_video));
    expect(input).toHaveValue("一批混合内容");
  });

  it("uses the localized request-error fallback instead of a transport message", async () => {
    vi.mocked(api.ingestInspiration).mockRejectedValue(new TypeError("Failed to fetch"));
    renderControl();
    const input = await submit("https://example.com/offline");

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("入库失败，请稍后重试"));
    expect(toast.error).not.toHaveBeenCalledWith("Failed to fetch");
    expect(input).toHaveValue("https://example.com/offline");
  });
});

describe("InspirationGallery and covers", () => {
  it("hides an optimistic edit outside the purpose filter without shifting the next offset", async () => {
    const client = new QueryClient();
    const detail = InspirationItemDetailSchema.parse(contract.comments_ready);
    const page = InspirationItemListSchema.parse(contract.items_purpose_ai);
    const video = page.items[0]!;
    const post = page.items[1]!;
    vi.mocked(api.listInspirationItems)
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({ ...page, items: [video] })
      .mockResolvedValueOnce({ ...page, items: [post] });
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
      client,
    );
    fireEvent.click(screen.getByRole("button", { name: "参考素材" }));
    expect(await screen.findByText(video.title)).toBeInTheDocument();

    const rollback = await patchInspirationPurposes(client, "ws-1", detail, ["technique"]);
    await waitFor(() => expect(screen.queryByText(video.title)).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByText(post.title)).toBeInTheDocument();
    expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({ purpose: "reference", offset: 1 }));

    rollback();
    expect(await screen.findByText(video.title)).toBeInTheDocument();
    expect(screen.getByText(post.title)).toBeInTheDocument();
  });

  it("identifies a local video and opens it for playback", async () => {
    const item = InspirationCardSchema.parse(contract.item_local);
    vi.mocked(api.listInspirationItems).mockResolvedValue({ items: [item], total: 1 });
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );
    fireEvent.click(await screen.findByText("本地"));
    expect(openItem).toHaveBeenCalledWith(item, { autoplay: true, list: [item] });
  });

  const galleryCategories = [
    { id: "design", path: "设计", parent: null, hue: 330, item_count: 5 },
    { id: "layout", path: "设计/构图", parent: "design", hue: 257, item_count: 3 },
    { id: "travel", path: "旅行", parent: null, hue: 200, item_count: 0 },
    { id: "fashion", path: "穿搭", parent: null, hue: 330, item_count: 1 },
  ];

  it("shows root-hue category tags, overflow and an explicit uncategorized state", async () => {
    const categorized = {
      ...contract.items.items[0],
      category: "设计/构图",
      categories: ["设计/构图", "旅行", "穿搭"],
    };
    const uncategorized = {
      ...contract.items.items[0],
      item_key: "douyin:uncategorized",
      platform_item_id: "uncategorized",
      title: "未分类条目",
      category: null,
      categories: [],
    };
    vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({
      total: 2,
      all_total: 2,
      category_counts: { "设计": 1, "设计/构图": 1, "旅行": 1, "穿搭": 1 },
      items: [categorized, uncategorized],
    }));
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={galleryCategories} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );

    expect(await screen.findByTitle("设计/构图")).toHaveAttribute(
      "style",
      "background-color: rgba(188, 78, 133, 0.13); border-color: rgba(188, 78, 133, 0.3);",
    );
    expect(screen.getByTitle("旅行")).toBeInTheDocument();
    expect(screen.getByText("+1")).toHaveAttribute("title", "穿搭");
    expect(screen.getByText("未分类")).toBeInTheDocument();
  });

  it("uses server counts across filters and category selection", async () => {
    vi.mocked(api.listInspirationItems).mockImplementation(async (_ws, params) => InspirationItemListSchema.parse(
      params?.content_type === "post"
        ? { total: 0, all_total: 2, category_counts: { "设计": 2, "设计/构图": 1, "旅行": 0, "穿搭": 0 }, items: [] }
        : { total: 1, all_total: 1200, category_counts: { "设计": 5, "设计/构图": 3, "旅行": 0, "穿搭": 1 }, items: [contract.items.items[0]] },
    ));
    const user = userEvent.setup();
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={galleryCategories} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );
    const sidebar = await screen.findByRole("complementary", { name: "灵感分类" });
    const all = within(sidebar).getByRole("button", { name: /全部灵感/ });
    await waitFor(() => expect(all).toHaveTextContent("1,200"));
    expect(within(sidebar).getByRole("button", { name: /设计/ })).toHaveTextContent("5");
    expect(within(sidebar).getByRole("button", { name: /构图/ })).toHaveTextContent("3");
    expect(within(sidebar).getByRole("button", { name: /旅行/ })).toHaveTextContent("0");

    await user.click(screen.getByRole("button", { name: "图文帖子" }));
    await waitFor(() => expect(all).toHaveTextContent("2"));
    expect(within(sidebar).getByRole("button", { name: /设计/ })).toHaveTextContent("2");
    await user.click(screen.getByRole("button", { name: "全部" }));
    await waitFor(() => expect(all).toHaveTextContent("1,200"));
    await user.click(within(sidebar).getByRole("button", { name: /构图/ }));
    await waitFor(() => expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({ category: "设计/构图" })));
    expect(all).toHaveTextContent("1,200");
    expect(within(sidebar).getByRole("button", { name: /设计/ })).toHaveTextContent("5");
  });

  it("tracks purpose counts, toggles a single purpose and keeps the selected category", async () => {
    const filtered = contract.items_purpose;
    const all = {
      ...contract.items_purpose_ai,
      items: [...filtered.items, ...contract.items_purpose_ai.items.filter((item) => item.content_type === "post")],
    };
    vi.mocked(api.listInspirationItems).mockImplementation(async (_ws, params) =>
      InspirationItemListSchema.parse({
        ...(params?.purpose === "technique" ? filtered : all),
        purpose_counts: { reference: 2, technique: 1 },
      }),
    );
    const user = userEvent.setup();
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={galleryCategories} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );
    const group = within(screen.getByRole("group", { name: "内容用途" }));
    const sidebar = within(screen.getByRole("complementary"));
    const category = sidebar.getByText("构图").closest("button")!;
    await waitFor(() => expect(category).toHaveTextContent("2"));
    await user.click(category);
    const technique = group.getByText("技法经验").closest("button")!;
    await waitFor(() => expect(technique).toHaveTextContent("1"));
    await user.click(technique);
    expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({
      category: "设计/构图", purpose: "technique", offset: 0,
    }));
    await waitFor(() => expect(category).toHaveTextContent("1"));
    expect(sidebar.getByText("全部灵感").closest("button")).toHaveTextContent("1");
    expect(category).toHaveAttribute("aria-current", "page");
    expect(technique).toHaveAttribute("aria-pressed", "true");
    const marks = within(screen.getByRole("article"));
    expect(marks.getByText("技法经验")).toHaveClass("font-medium", "text-foreground");
    expect(marks.getByText("参考素材")).not.toHaveClass("font-medium");
    await user.click(technique);
    await waitFor(() => expect(category).toHaveTextContent("2"));
    expect(group.getByText("参考素材").closest("button")).toHaveTextContent("2");
    expect(technique).toHaveAttribute("aria-pressed", "false");
    expect(api.listInspirationItems).toHaveBeenLastCalledWith("ws-1", expect.objectContaining({
      category: "设计/构图", purpose: undefined,
    }));
  });

  it("falls back to status category counts but hides the column for old list responses", async () => {
    vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({
      total: 0,
      all_total: 7,
      items: [],
    }));
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={galleryCategories} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );
    const sidebar = await screen.findByRole("complementary", { name: "灵感分类" });
    await waitFor(() => expect(within(sidebar).getByRole("button", { name: /全部灵感/ })).toHaveTextContent("7"));
    expect(within(sidebar).getByRole("button", { name: /设计/ })).toHaveTextContent("5");
  });

  it("does not turn missing count fields into misleading zeros", async () => {
    const withoutCounts = galleryCategories.map(({ item_count: _count, ...category }) => category);
    vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({ total: 0, items: [] }));
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={withoutCounts} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );
    const sidebar = await screen.findByRole("complementary", { name: "灵感分类" });
    await screen.findByText("没有符合条件的灵感");
    expect(within(sidebar).getByRole("button", { name: "全部灵感" })).toHaveTextContent("全部灵感");
    expect(within(sidebar).getByRole("button", { name: "设计" })).toHaveTextContent("设计");
    expect(within(sidebar).queryByText("0")).not.toBeInTheDocument();
  });
  it("shows the real total duration for a video without an explicit slice", async () => {
    const result = InspirationItemListSchema.parse({
      total: 1,
      items: [{ ...contract.items.items[0], slice: null, duration_seconds: 20.432 }],
    });
    vi.mocked(api.listInspirationItems).mockResolvedValue(result);
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );

    expect(await screen.findByText("0:20")).toBeInTheDocument();
  });

  it.each([
    {
      anchor: "@12500-17500:L2-3",
      slice: { start_seconds: 12.5, end_seconds: 17.5, preferred_media: "video" as const },
    },
    { anchor: "@summary", slice: null },
    { anchor: "@17500-12500:L2-3", slice: null },
  ])("forwards only a valid anchor on an unsliced video: $anchor", async ({ anchor, slice }) => {
    const item = InspirationItemListSchema.parse({
      total: 1,
      items: [{
        ...contract.items.items[0],
        slice: null,
        anchor: `${contract.item_video.item_key}${anchor}`,
      }],
    }).items[0]!;
    vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({ total: 1, items: [item] }));
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "播放视频切片：镜头构图" }));
    expect(openItem).toHaveBeenCalledWith({ ...item, slice }, { autoplay: true, list: [{ ...item, slice }] });
  });

  it("keeps a healthy cover and focused card mounted while a failed cover resets", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const item = InspirationCardSchema.parse(contract.items.items[0]);
    const healthy = InspirationCardSchema.parse({
      ...contract.items.items[0],
      item_key: "douyin:healthy",
      platform_item_id: "healthy",
      title: "健康封面",
    });
    vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({ total: 2, items: [item, healthy] }));
    renderWithQuery(
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />,
      queryClient,
    );
    const button = await screen.findByRole("button", { name: "播放视频切片：健康封面" });
    button.focus();
    const [image, healthyImage] = document.querySelectorAll("img");
    fireEvent.error(image!);
    await waitFor(() => expect(new URL(image!.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.error(image!);
    await waitFor(() => expect(document.querySelector("img")).toBe(healthyImage));

    const refreshed = InspirationCardSchema.parse({ ...contract.items.items[0], highlight: "刷新后的亮点" });
    vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({ total: 2, items: [refreshed, healthy] }));
    await queryClient.refetchQueries({ queryKey: inspirationKeys.items("ws-1") });

    expect(await screen.findByText("刷新后的亮点")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "播放视频切片：健康封面" })).toBe(button);
    expect(button).toHaveFocus();
    await waitFor(() => expect(document.querySelectorAll("img")).toHaveLength(2));
    expect(Array.from(document.querySelectorAll("img"))).toContain(healthyImage);
  });

  it("retries both cover sources once when a component update keeps the same item id and URLs", async () => {
    const item = InspirationCardSchema.parse(contract.items.items[0]);
    const view = renderWithQuery(<InspirationCover item={item} />);
    const first = document.querySelector("img")!;
    const originalSrc = first.src;
    fireEvent.error(first);
    await waitFor(() => expect(new URL(first.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.error(first);
    await waitFor(() => expect(document.querySelector("img")).toBeNull());

    const refreshed = InspirationCardSchema.parse({
      ...contract.items.items[0],
      title: "刷新后的标题",
    });
    const refreshedTree = (
      <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
        <QueryClientProvider client={new QueryClient()}>
          <InspirationCover item={refreshed} />
        </QueryClientProvider>
      </I18nProvider>
    );
    view.rerender(refreshedTree);

    await waitFor(() => expect(document.querySelector("img")).not.toBeNull());
    const replacement = document.querySelector("img")!;
    expect(replacement.src).toBe(originalSrc);
    fireEvent.error(replacement);
    await waitFor(() => expect(new URL(replacement.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.error(replacement);
    await waitFor(() => expect(document.querySelector("img")).toBeNull());

    view.rerender(refreshedTree);
    expect(document.querySelector("img")).toBeNull();
  });

  it("allows one new primary/fallback cycle after a real query refresh reuses unchanged cached data", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(api.listInspirationItems).mockImplementation(async () => InspirationItemListSchema.parse({
      total: 1,
      items: [contract.items.items[0]],
    }));
    const gallery = (
      <InspirationGallery workspaceId="ws-1" categories={[]} isAdmin={false} onOpenReview={vi.fn()} onFocusChange={vi.fn()} />
    );
    const tree = (
      <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
        <QueryClientProvider client={client}>{gallery}</QueryClientProvider>
      </I18nProvider>
    );
    const view = render(tree);
    await waitFor(() => expect(document.querySelector("img")).not.toBeNull());
    const first = document.querySelector("img")!;
    const originalSrc = first.src;
    fireEvent.error(first);
    await waitFor(() => expect(new URL(first.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.error(first);
    await waitFor(() => expect(document.querySelector("img")).toBeNull());

    const queryKey = [...inspirationKeys.items("ws-1"), "gallery", null, "all", undefined, ""];
    const cached = client.getQueryData(queryKey);
    expect(cached).toBeDefined();
    await client.refetchQueries({ queryKey: inspirationKeys.items("ws-1") });
    expect(client.getQueryData(queryKey)).toBe(cached);
    await waitFor(() => expect(document.querySelector("img")).not.toBeNull());
    const refreshed = document.querySelector("img")!;
    expect(refreshed.src).toBe(originalSrc);

    fireEvent.error(refreshed);
    await waitFor(() => expect(new URL(refreshed.src).searchParams.get("fallback")).toBe("1"));
    fireEvent.error(refreshed);
    await waitFor(() => expect(document.querySelector("img")).toBeNull());
    const requestCount = vi.mocked(api.listInspirationItems).mock.calls.length;
    view.rerender(tree);
    expect(document.querySelector("img")).toBeNull();
    expect(api.listInspirationItems).toHaveBeenCalledTimes(requestCount);
  });
});
