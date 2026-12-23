import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import zhHansInspiration from "../locales/zh-Hans/inspiration.json";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  api,
  inspirationKeys,
  type InspirationCard,
  type InspirationCategory,
  type InspirationConceptDetail,
  type InspirationConceptSummary,
  type InspirationItemDetail,
  InspirationCardSchema,
  InspirationCategorySchema,
  InspirationConceptDetailSchema,
  InspirationConceptSummarySchema,
  InspirationSampleSchema,
  InspirationItemDetailSchema,
  InspirationItemListSchema,
  InspirationOperationSchema,
  InspirationUndoSchema,
} from "@multica/core/api";
import type * as CoreApi from "@multica/core/api";
import contract from "../../core/api/__fixtures__/inspiration-contract.v1.json";
import { InspirationWiki } from "./wiki";
import type { InspirationFocus } from "./types";

const state = vi.hoisted(() => ({
  activeItem: null as InspirationCard | null,
  drawerItem: null as InspirationCard | null,
  play: vi.fn(),
  openItem: vi.fn(),
  closeItem: vi.fn(),
  togglePlayback: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("./player", () => ({
  useInspirationPlayer: () => ({
    activeItem: state.activeItem,
    drawerItem: state.drawerItem,
    isPlaying: false,
    play: state.play,
    openItem: state.openItem,
    closeItem: state.closeItem,
    stop: vi.fn(),
    togglePlayback: state.togglePlayback,
  }),
}));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreApi>()),
  api: {
    getBaseUrl: vi.fn(() => ""),
    getInspirationConcept: vi.fn(),
    getInspirationItem: vi.fn(),
    createInspirationCategory: vi.fn(),
    createInspirationConcept: vi.fn(),
    undoInspirationOperation: vi.fn(),
    updateInspirationConcept: vi.fn(),
    mountInspirationConcept: vi.fn(),
    unmountInspirationConcept: vi.fn(),
    listInspirationItems: vi.fn(),
  },
}));

const categories: InspirationCategory[] = [
  { id: "design", path: "设计", parent: null, hue: 220 },
  { id: "combat", path: "设计/战斗", parent: "design", hue: 20 },
].map((category) => InspirationCategorySchema.parse(category));
const concepts: InspirationConceptSummary[] = [
  { concept_id: "hitstop", title: "打击感顿帧", category: "设计/战斗", status: "active" },
  { concept_id: "frames", title: "前后摇", category: "设计/战斗", status: "active" },
].map((concept) => InspirationConceptSummarySchema.parse(concept));

function card(itemKey: string, title: string, contentType: "video" | "post"): InspirationCard {
  return InspirationCardSchema.parse({
    item_key: itemKey,
    title,
    platform: "bilibili",
    platform_item_id: itemKey,
    duration_seconds: 90,
    content_type: contentType,
    submitted_by: null,
    has_cover: false,
    highlight: "真实亮点",
    category: "设计/战斗",
    categories: ["设计/战斗"],
    concepts: [],
    slice: contentType === "video"
      ? { start_seconds: 4, end_seconds: 18, preferred_media: "video" }
      : null,
    post: contentType === "post"
      ? { highlight_paragraph: 1, page_count: 3, aspect_ratio: "3:4" }
      : null,
  });
}

function detail(samples: InspirationConceptDetail["samples"] = []): InspirationConceptDetail {
  return InspirationConceptDetailSchema.parse({
    ...concepts[0]!,
    format_version: 1,
    related_concepts: [],
    proposed_by: null,
    definition: "旧定义",
    scenarios: ["旧场景"],
    samples,
  });
}

function sample(item: InspirationCard): InspirationConceptDetail["samples"][number] {
  const parsed = InspirationSampleSchema.parse({
    item_key: item.item_key,
    note: "可复现的真实样例",
    start_seconds: item.slice?.start_seconds ?? null,
    end_seconds: item.slice?.end_seconds ?? null,
    highlight_paragraph: item.post?.highlight_paragraph ?? null,
    added_by_type: "admin",
    added_by_id: "admin",
    added_by_name: "管理员",
    state: "ok",
    requested_at: "2026-12-21T08:00:00Z",
    decided_by_id: "admin",
    decided_at: "2026-12-21T08:01:00Z",
    reject_reason: "",
  });
  return { ...parsed, item };
}

function renderWiki({
  selectedConceptId = "hitstop",
  isAdmin = false,
  onSelectConcept = vi.fn(),
  onFocusChange = vi.fn(),
}: {
  selectedConceptId?: string | null;
  isAdmin?: boolean;
  onSelectConcept?: (id: string | null) => void;
  onFocusChange?: (focus: Partial<InspirationFocus>) => void;
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const rendered = render(
    <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
      <QueryClientProvider client={client}>
        <InspirationWiki
        workspaceId="ws-1"
        categories={categories}
        concepts={concepts}
        isAdmin={isAdmin}
        selectedConceptId={selectedConceptId}
        onSelectConcept={onSelectConcept}
        onFocusChange={onFocusChange}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  return { ...rendered, invalidate, onSelectConcept, onFocusChange };
}

beforeEach(() => {
  state.activeItem = null;
  state.drawerItem = null;
  vi.mocked(api.getInspirationConcept).mockResolvedValue(detail([sample(card("video-1", "Existing video", "video"))]));
  vi.mocked(api.getInspirationItem).mockResolvedValue(InspirationItemDetailSchema.parse({
    ...card("post-1", "Post sample", "post"),
    author: { name: "作者" },
    published_at: null,
    url: "https://example.test/post-1",
    description: "",
    summary: "",
    paragraphs: ["第一段", "第二段", "第三段"],
  }));
  vi.mocked(api.createInspirationCategory).mockResolvedValue(InspirationOperationSchema.parse({ operation_id: "category-op" }));
  vi.mocked(api.createInspirationConcept).mockResolvedValue(InspirationOperationSchema.parse({ operation_id: "create-op" }));
  vi.mocked(api.undoInspirationOperation).mockResolvedValue(InspirationUndoSchema.parse({ operation_id: "create-op", undone: true }));
  vi.mocked(api.updateInspirationConcept).mockResolvedValue(InspirationOperationSchema.parse({ operation_id: "edit-op" }));
  vi.mocked(api.mountInspirationConcept).mockResolvedValue(InspirationOperationSchema.parse({ operation_id: "mount-op" }));
  vi.mocked(api.unmountInspirationConcept).mockResolvedValue(InspirationOperationSchema.parse({ operation_id: "unmount-op" }));
  vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({
    total: 2,
    items: [card("video-2", "Video sample", "video"), card("post-1", "Post sample", "post")],
  }));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("InspirationWiki", () => {
  it.each([
    { isAdmin: false, action: "提议概念" },
    { isAdmin: true, action: "新建概念" },
  ])("submits a $action and supports undo", async ({ isAdmin, action }) => {
    const onSelectConcept = vi.fn();
    renderWiki({ selectedConceptId: null, isAdmin, onSelectConcept });
    fireEvent.click(screen.getByRole("button", { name: action }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("概念名称"), { target: { value: "节奏" } });
    fireEvent.change(within(dialog).getByLabelText("所属分类"), { target: { value: "设计/战斗" } });
    fireEvent.change(within(dialog).getByLabelText("定义"), { target: { value: "时间组织方式" } });
    if (!isAdmin) {
      fireEvent.change(within(dialog).getByLabelText("提议理由（可选）"), { target: { value: "补齐音乐术语" } });
    }
    fireEvent.click(within(dialog).getByRole("button", { name: action }));

    await waitFor(() => expect(api.createInspirationConcept).toHaveBeenCalledTimes(1));
    const input = vi.mocked(api.createInspirationConcept).mock.calls[0]![1];
    expect(input).toMatchObject({
      title: "节奏",
      category: "设计/战斗",
      definition: "时间组织方式",
      ...(isAdmin ? {} : { status: "proposed", reason: "补齐音乐术语" }),
    });
    expect(typeof input.concept_id).toBe("string");
    expect(input.concept_id.length).toBeGreaterThan(0);
    if (isAdmin) expect(input).not.toHaveProperty("status");
    await waitFor(() => expect(onSelectConcept).toHaveBeenCalledWith(input.concept_id));

    const toastOptions = state.toast.success.mock.calls[0]?.[1];
    toastOptions?.action?.onClick();
    await waitFor(() => expect(api.undoInspirationOperation).toHaveBeenCalledWith("ws-1", "create-op"));
    await waitFor(() => expect(onSelectConcept).toHaveBeenCalledWith(null));
  });

  it("browses the category tree and reports concept focus", async () => {
    const { onSelectConcept, onFocusChange } = renderWiki({ selectedConceptId: null });
    const titles = await screen.findAllByText("打击感顿帧");
    const gridCard = titles[titles.length - 1]!.closest("button");
    expect(gridCard).not.toBeNull();
    fireEvent.click(gridCard!);
    expect(onSelectConcept).toHaveBeenCalledWith("hitstop");
    expect(onFocusChange).toHaveBeenCalledWith({
      view: "wiki",
      category: "设计/战斗",
      concept: "hitstop",
      item: undefined,
    });
  });

  it("lets a member edit an active concept without sending status", async () => {
    const { invalidate } = renderWiki();
    fireEvent.click(await screen.findByRole("button", { name: "编辑概念" }));
    fireEvent.change(screen.getByLabelText("概念名称"), { target: { value: "新的概念名" } });
    fireEvent.change(screen.getByLabelText("定义"), { target: { value: "新的定义" } });
    fireEvent.change(screen.getByLabelText("适用场景（每行一条）"), { target: { value: "场景一\n场景二" } });
    const form = screen.getByLabelText("定义").closest("form")!;
    fireEvent.click(within(form).getByRole("button", { name: "前后摇" }));
    fireEvent.click(within(form).getByRole("button", { name: "保存概念" }));

    await waitFor(() => expect(api.updateInspirationConcept).toHaveBeenCalledWith("ws-1", "hitstop", {
      definition: "新的定义",
      scenarios: ["场景一", "场景二"],
      title: "新的概念名",
      category: "设计/战斗",
      related_concepts: ["frames"],
    }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: inspirationKeys.all("ws-1") });
    expect(state.toast.success).toHaveBeenCalledWith("概念保存成功：新的概念名", expect.anything());
  });

  it("debounces mount searches until 300ms after the last keystroke", async () => {
    renderWiki();
    const open = await screen.findByRole("button", { name: "申请挂载样例" });
    vi.useFakeTimers();
    fireEvent.click(open);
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
    expect(api.listInspirationItems).toHaveBeenCalledWith("ws-1", expect.objectContaining({ q: "镜头节奏" }));
  });

  it("waits for post details and recovers from a detail failure before mounting", async () => {
    const pendingDetail = Promise.withResolvers<InspirationItemDetail>();
    vi.mocked(api.getInspirationItem).mockReturnValueOnce(pendingDetail.promise);
    renderWiki();
    fireEvent.click(await screen.findByRole("button", { name: "申请挂载样例" }));
    fireEvent.click((await screen.findByText("Post sample")).closest("button")!);

    expect(await screen.findByRole("status")).toHaveTextContent("正在加载详情");
    expect(screen.getByRole("button", { name: "提交申请" })).toBeDisabled();
    expect(screen.queryByLabelText("高亮段落序号（从 1 开始）")).not.toBeInTheDocument();
    expect(api.mountInspirationConcept).not.toHaveBeenCalled();

    pendingDetail.reject(new Error("forbidden"));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法读取灵感详情");
    expect(screen.getByRole("button", { name: "提交申请" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));

    const paragraph = await screen.findByLabelText("高亮段落序号（从 1 开始）");
    expect(paragraph).toHaveAttribute("max", "3");
    expect(screen.getByRole("button", { name: "提交申请" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "提交申请" }));
    await waitFor(() => expect(api.mountInspirationConcept).toHaveBeenCalledWith("ws-1", "hitstop", {
      item_key: "post-1",
      highlight_paragraph: 1,
    }));
  });

  it("submits a member post mount with only its highlight paragraph", async () => {
    renderWiki();
    fireEvent.click(await screen.findByRole("button", { name: "申请挂载样例" }));
    const title = await screen.findByText("Post sample");
    fireEvent.click(title.closest("button")!);
    fireEvent.change(await screen.findByLabelText("高亮段落序号（从 1 开始）"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("挂载说明（可选）"), { target: { value: "第三段直接解释概念" } });
    fireEvent.click(screen.getByRole("button", { name: "提交申请" }));

    await waitFor(() => expect(api.mountInspirationConcept).toHaveBeenCalledWith("ws-1", "hitstop", {
      item_key: "post-1",
      highlight_paragraph: 2,
      note: "第三段直接解释概念",
    }));
    expect(state.toast.success).toHaveBeenCalledWith("挂载申请提交成功：打击感顿帧", expect.anything());
  });

  it("mounts an audio sample with its range and lets an admin unmount samples", async () => {
    const { invalidate } = renderWiki({ isAdmin: true });
    fireEvent.click(await screen.findByRole("button", { name: "挂载样例" }));
    const title = await screen.findByText("Video sample");
    fireEvent.click(title.closest("button")!);
    fireEvent.change(screen.getByLabelText("开始秒数"), { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText("结束秒数"), { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: "音频切片" }));
    fireEvent.click(screen.getByRole("button", { name: "确认挂载" }));

    await waitFor(() => expect(api.mountInspirationConcept).toHaveBeenCalledWith("ws-1", "hitstop", {
      item_key: "video-2",
      start_seconds: 5,
      end_seconds: 12,
      preferred_media: "audio",
    }));
    fireEvent.click(await screen.findByRole("button", { name: "移出" }));
    await waitFor(() => expect(api.unmountInspirationConcept).toHaveBeenCalledWith("ws-1", "hitstop", "video-1"));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: inspirationKeys.all("ws-1") });
    expect(state.toast.success).toHaveBeenCalledWith("样例移出成功：Existing video", expect.anything());
  });

  it("submits video explicitly after switching back from audio", async () => {
    renderWiki({ isAdmin: true });
    fireEvent.click(await screen.findByRole("button", { name: "挂载样例" }));
    const title = await screen.findByText("Video sample");
    fireEvent.click(title.closest("button")!);
    fireEvent.click(screen.getByRole("button", { name: "音频切片" }));
    fireEvent.click(screen.getByRole("button", { name: "视频切片" }));
    fireEvent.click(screen.getByRole("button", { name: "确认挂载" }));

    await waitFor(() => expect(api.mountInspirationConcept).toHaveBeenCalledWith("ws-1", "hitstop", {
      item_key: "video-2",
      start_seconds: 4,
      end_seconds: 18,
      preferred_media: "video",
    }));
  });

  it("uses mounted media overrides for inline playback and details", async () => {
    const media = { ...card("video-1", "Existing video", "video"), slice: null };
    vi.mocked(api.getInspirationConcept).mockResolvedValue(detail([{
      ...sample(media),
      start_seconds: 30,
      end_seconds: 40,
      preferred_media: "audio",
    }]));
    renderWiki();

    fireEvent.click(await screen.findByRole("button", { name: "原地播放" }));
    expect(state.play).toHaveBeenCalledWith(expect.objectContaining({
      slice: { start_seconds: 30, end_seconds: 40, preferred_media: "audio" },
    }), { preview: true });
    expect(media.slice).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "查看详情" }));
    expect(state.openItem).toHaveBeenCalledWith(expect.objectContaining({
      slice: { start_seconds: 30, end_seconds: 40, preferred_media: "audio" },
    }));
  });

  it("preserves a mounted post highlight of zero", async () => {
    const media = card("post-1", "Existing post", "post");
    vi.mocked(api.getInspirationConcept).mockResolvedValue(detail([{
      ...sample(media),
      highlight_paragraph: 0,
    }]));
    renderWiki();

    fireEvent.click(await screen.findByRole("button", { name: "展开原文高亮" }));
    expect(state.openItem).toHaveBeenLastCalledWith(expect.objectContaining({
      post: expect.objectContaining({ highlight_paragraph: 0 }),
    }));
    fireEvent.click(screen.getByRole("button", { name: "查看详情" }));
    expect(state.openItem).toHaveBeenLastCalledWith(expect.objectContaining({
      post: expect.objectContaining({ highlight_paragraph: 0 }),
    }));
    expect(media.post?.highlight_paragraph).toBe(1);
  });

  it("does not toggle a different video anchor of the active item", async () => {
    const media = card("video-1", "Existing video", "video");
    state.activeItem = {
      ...media,
      slice: { ...media.slice!, start_seconds: 30, end_seconds: 40 },
    };
    vi.mocked(api.getInspirationConcept).mockResolvedValue(detail([
      { ...sample(media), start_seconds: 30, end_seconds: 40 },
      { ...sample(media), start_seconds: 50, end_seconds: 60, requested_at: "2026-12-21T08:02:00Z" },
    ]));
    renderWiki();

    fireEvent.click(await screen.findByRole("button", { name: "原地播放" }));
    expect(state.play).toHaveBeenCalledWith(expect.objectContaining({
      slice: expect.objectContaining({ start_seconds: 50, end_seconds: 60 }),
    }), { preview: true });
    expect(state.togglePlayback).not.toHaveBeenCalled();
  });

  it("does not close a different post anchor of the drawer item", async () => {
    const media = card("post-1", "Existing post", "post");
    state.drawerItem = {
      ...media,
      post: { ...media.post!, highlight_paragraph: 0 },
    };
    vi.mocked(api.getInspirationConcept).mockResolvedValue(detail([
      { ...sample(media), highlight_paragraph: 0 },
      { ...sample(media), highlight_paragraph: 2, requested_at: "2026-12-21T08:02:00Z" },
    ]));
    renderWiki();

    fireEvent.click(await screen.findByRole("button", { name: "展开原文高亮" }));
    expect(state.openItem).toHaveBeenCalledWith(expect.objectContaining({
      post: expect.objectContaining({ highlight_paragraph: 2 }),
    }));
    expect(state.closeItem).not.toHaveBeenCalled();
  });

  it("creates an empty category as an admin and supports undo", async () => {
    const existing = categories.splice(0);
    try {
      renderWiki({ selectedConceptId: null, isAdmin: true });
      fireEvent.click(screen.getByRole("button", { name: "新建分类" }));
      fireEvent.change(screen.getByLabelText("分类路径"), { target: { value: "音乐/节奏" } });
      fireEvent.click(screen.getByRole("button", { name: "新建分类" }));
      await waitFor(() => expect(api.createInspirationCategory).toHaveBeenCalledWith("ws-1", { path: "音乐/节奏" }));
      expect(state.toast.success).toHaveBeenCalledWith("分类创建成功：音乐/节奏", expect.anything());
      state.toast.success.mock.calls[0]?.[1]?.action?.onClick();
      await waitFor(() => expect(api.undoInspirationOperation).toHaveBeenCalledWith("ws-1", "category-op"));
    } finally {
      categories.push(...existing);
    }
  });

  it("edits a proposed concept and supports undo", async () => {
    vi.mocked(api.getInspirationConcept).mockResolvedValue(InspirationConceptDetailSchema.parse({ ...detail(), status: "proposed" }));
    renderWiki();

    fireEvent.click(await screen.findByRole("button", { name: "编辑概念" }));
    fireEvent.change(screen.getByLabelText("概念名称"), { target: { value: "修改后的概念" } });
    fireEvent.change(screen.getByLabelText("所属分类"), { target: { value: "设计" } });
    fireEvent.click(screen.getByRole("button", { name: "保存概念" }));
    await waitFor(() => expect(api.updateInspirationConcept).toHaveBeenCalledWith("ws-1", "hitstop", expect.objectContaining({
      title: "修改后的概念",
      category: "设计",
    })));
    state.toast.success.mock.calls[0]?.[1]?.action?.onClick();
    await waitFor(() => expect(api.undoInspirationOperation).toHaveBeenCalledWith("ws-1", "edit-op"));
  });

  it("allows the first mount on a proposed concept", async () => {
    vi.mocked(api.getInspirationConcept).mockResolvedValue(InspirationConceptDetailSchema.parse({ ...detail(), status: "proposed" }));
    renderWiki();

    fireEvent.click((await screen.findAllByRole("button", { name: "申请挂载样例" }))[0]!);
    const dialog = screen.getByRole("dialog");
    fireEvent.click((await within(dialog).findByText("Video sample")).closest("button")!);
    fireEvent.click(screen.getByRole("button", { name: "提交申请" }));

    await waitFor(() => expect(api.mountInspirationConcept).toHaveBeenCalledWith("ws-1", "hitstop", expect.objectContaining({ item_key: "video-2" })));
  });

  it("lets an item missing from concept detail return as pending after remounting", async () => {
    const media = card("video-1", "Remounted sample", "video");
    const pending = { ...sample(media), state: "pending" as const, reject_reason: null };
    vi.mocked(api.getInspirationConcept)
      .mockResolvedValueOnce(detail())
      .mockResolvedValueOnce(detail([pending]));
    vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({ total: 1, items: [media] }));
    renderWiki();

    expect(await screen.findByText("这个概念还没有样例")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "申请挂载样例" })[0]!);
    const dialog = screen.getByRole("dialog");
    fireEvent.click((await within(dialog).findByText("Remounted sample")).closest("button")!);
    fireEvent.click(screen.getByRole("button", { name: "提交申请" }));

    await waitFor(() => expect(api.mountInspirationConcept).toHaveBeenCalledWith("ws-1", "hitstop", expect.objectContaining({ item_key: "video-1" })));
    expect(await screen.findByText("Remounted sample")).toBeInTheDocument();
    expect(screen.getByText("待审批")).toBeInTheDocument();
  });

  it("validates a golden post against its two paragraphs, not its single image", async () => {
    const golden = InspirationItemDetailSchema.parse(contract.item_post);
    vi.mocked(api.listInspirationItems).mockResolvedValue(InspirationItemListSchema.parse({ total: 1, items: [golden] }));
    vi.mocked(api.getInspirationItem).mockResolvedValue(golden);
    renderWiki({ isAdmin: true });
    fireEvent.click(await screen.findByRole("button", { name: "挂载样例" }));
    fireEvent.click((await screen.findByText(golden.title)).closest("button")!);
    const paragraph = await screen.findByLabelText("高亮段落序号（从 1 开始）");
    await waitFor(() => expect(paragraph).toHaveAttribute("max", "2"));

    fireEvent.click(screen.getByRole("button", { name: "确认挂载" }));
    await waitFor(() => expect(api.mountInspirationConcept).toHaveBeenCalledWith("ws-1", "hitstop", {
      item_key: golden.item_key,
      highlight_paragraph: 1,
    }));

    fireEvent.click(screen.getByRole("button", { name: "挂载样例" }));
    fireEvent.click((await screen.findByText(golden.title)).closest("button")!);
    for (const invalid of ["0", "3"]) {
      fireEvent.change(screen.getByLabelText("高亮段落序号（从 1 开始）"), { target: { value: invalid } });
      fireEvent.submit(screen.getByLabelText("高亮段落序号（从 1 开始）").closest("form")!);
      expect(await screen.findByRole("alert")).toHaveTextContent("1 到 2");
    }
    expect(api.mountInspirationConcept).toHaveBeenCalledTimes(1);
  });

  it("archives back to the grid without refreshing the invisible detail and keeps undo", async () => {
    const onSelectConcept = vi.fn();
    renderWiki({ isAdmin: true, onSelectConcept });
    fireEvent.click(await screen.findByRole("button", { name: "编辑概念" }));
    fireEvent.click(screen.getByRole("button", { name: "归档概念" }));

    await waitFor(() => expect(api.updateInspirationConcept).toHaveBeenCalledWith("ws-1", "hitstop", { status: "archived" }));
    await waitFor(() => expect(onSelectConcept).toHaveBeenCalledWith(null));
    expect(screen.getByRole("heading", { name: "战斗" })).toBeInTheDocument();
    expect(api.getInspirationConcept).toHaveBeenCalledTimes(1);
    expect(state.toast.success).toHaveBeenCalledWith("概念归档成功：打击感顿帧", expect.anything());
    state.toast.success.mock.calls[0]?.[1]?.action?.onClick();
    await waitFor(() => expect(api.undoInspirationOperation).toHaveBeenCalledWith("ws-1", "edit-op"));
  });

  it("rejects video ranges beyond duration and post paragraphs outside the 1-based range", async () => {
    renderWiki({ isAdmin: true });
    fireEvent.click(await screen.findByRole("button", { name: "挂载样例" }));
    fireEvent.click((await screen.findByText("Video sample")).closest("button")!);
    fireEvent.change(screen.getByLabelText("结束秒数"), { target: { value: "91" } });
    fireEvent.click(screen.getByRole("button", { name: "确认挂载" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("0 ≤ 开始时间 < 结束时间 ≤ 90 秒");
    expect(api.mountInspirationConcept).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("Post sample").closest("button")!);
    const paragraph = await screen.findByLabelText("高亮段落序号（从 1 开始）");
    fireEvent.change(paragraph, { target: { value: "0" } });
    fireEvent.submit(paragraph.closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent("1 到 3");
    fireEvent.change(paragraph, { target: { value: "4" } });
    fireEvent.submit(paragraph.closest("form")!);
    expect(api.mountInspirationConcept).not.toHaveBeenCalled();
  });

  it("does not add concepts from other categories to an empty category", async () => {
    categories.push(InspirationCategorySchema.parse({ id: "music", path: "音乐", parent: "", hue: 80 }));
    try {
      renderWiki({ selectedConceptId: null });
      fireEvent.click(screen.getByText("音乐").closest("button")!);
      expect(within(screen.getByRole("main")).queryByText("打击感顿帧")).toBeNull();
    } finally {
      categories.pop();
    }
  });

  it("uses the shared player and renders a recoverable detail error", async () => {
    const { unmount } = renderWiki();
    fireEvent.click(await screen.findByRole("button", { name: "原地播放" }));
    expect(state.play).toHaveBeenCalledWith(expect.objectContaining({ item_key: "video-1" }), { preview: true });
    unmount();

    vi.mocked(api.getInspirationConcept).mockRejectedValueOnce(new Error("forbidden"));
    renderWiki();
    expect(await screen.findByText("概念没有加载出来")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新加载" })).toBeInTheDocument();
  });
});
