// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError, clientErrorMessage, errorCode } from "./client";
import { inspirationKeys, inspirationMediaPath, inspirationMediaUrl } from "./labrastro-inspiration-api";
import { parseRequiredResponse } from "./labrastro-api-helpers";
import {
  InspirationCommentJobSchema,
  InspirationCommentRefreshSchema,
  InspirationConceptDetailSchema,
  InspirationConceptListSchema,
  InspirationIngestJobsSchema,
  InspirationIngestResultSchema,
  InspirationItemDetailSchema,
  InspirationItemListSchema,
  InspirationMediaMetaSchema,
  InspirationOperationSchema,
  InspirationReviewSchema,
  InspirationStatusSchema,
  InspirationSubmissionListSchema,
  InspirationUndoSchema,
} from "./labrastro-inspiration-schemas";
// Byte-identical to kb/tests/fixtures at 3291e8158f472afd1e4d7c9309b74f73c1e6f043.
import contract from "./__fixtures__/inspiration-contract.v1.json";

afterEach(() => vi.unstubAllGlobals());

const client = () => new ApiClient("https://example.test");

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function card() {
  return {
    item_key: "bili:video/1",
    title: "切片",
    platform: "bili",
    platform_item_id: "video/1",
    duration_seconds: 90,
    content_type: "video",
    submitted_by: null,
    has_cover: true,
    highlight: "重点",
    category: "音乐/复调",
    categories: ["音乐/复调"],
    concepts: [],
    slice: { start_seconds: 4, end_seconds: 20, preferred_media: "audio" },
    post: null,
  };
}

function sample() {
  return {
    item_key: "bili:video/1",
    note: "样例",
    added_by_type: "member",
    added_by_id: "member-1",
    added_by_name: "成员",
    state: "pending",
    requested_at: "2026-12-21T00:00:00Z",
    reject_reason: "",
  };
}

describe("inspiration transport contracts", () => {
  const responseSchemas = {
    approve: InspirationOperationSchema,
    categories_replace: InspirationOperationSchema,
    category_create: InspirationOperationSchema,
    category_recreate: InspirationOperationSchema,
    comments_disabled: InspirationItemDetailSchema,
    comments_empty: InspirationItemDetailSchema,
    comments_failed_snapshot_kept: InspirationItemDetailSchema,
    comments_job_empty: InspirationCommentJobSchema,
    comments_job_failed: InspirationCommentJobSchema,
    comments_job_queued: InspirationCommentJobSchema,
    comments_job_ready: InspirationCommentJobSchema,
    comments_not_fetched: InspirationItemDetailSchema,
    comments_ready: InspirationItemDetailSchema,
    comments_refresh_202: InspirationCommentRefreshSchema,
    comments_refresh_202_failed: InspirationCommentRefreshSchema,
    comments_refresh_202_ready: InspirationCommentRefreshSchema,
    comments_refresh_pending: InspirationItemDetailSchema,
    concept: InspirationConceptDetailSchema,
    concept_ai: InspirationConceptDetailSchema,
    concept_ai_archive: InspirationOperationSchema,
    concept_create: InspirationOperationSchema,
    concept_for_mount: InspirationOperationSchema,
    concept_proposed_with_ai_sample: InspirationConceptDetailSchema,
    concepts: InspirationConceptListSchema,
    ingest_duplicate: InspirationIngestResultSchema,
    ingest_failed: InspirationIngestResultSchema,
    ingest_paused: InspirationIngestResultSchema,
    ingest_queued: InspirationIngestResultSchema,
    item_local: InspirationItemDetailSchema,
    item_post: InspirationItemDetailSchema,
    item_video: InspirationItemDetailSchema,
    item_video_slice: InspirationItemDetailSchema,
    items: InspirationItemListSchema,
    items_concept_ai: InspirationItemListSchema,
    items_purpose: InspirationItemListSchema,
    items_purpose_ai: InspirationItemListSchema,
    items_recategorized: InspirationItemListSchema,
    jobs: InspirationIngestJobsSchema,
    media_comment_thumb_meta: InspirationMediaMetaSchema,
    media_meta: InspirationMediaMetaSchema,
    mount: InspirationOperationSchema,
    my_submissions: InspirationSubmissionListSchema,
    purposes_replace: InspirationOperationSchema,
    review_ai: InspirationReviewSchema,
    review_all: InspirationReviewSchema,
    review_concept: InspirationReviewSchema,
    review_mount: InspirationReviewSchema,
    review_newcat: InspirationReviewSchema,
    review_uncertain: InspirationReviewSchema,
    review_unsorted: InspirationReviewSchema,
    search_fallback: InspirationItemListSchema,
    status_ai: InspirationStatusSchema,
    status_degraded: InspirationStatusSchema,
    status_member: InspirationStatusSchema,
    status_ok: InspirationStatusSchema,
    undo: InspirationUndoSchema,
    undo_categories: InspirationUndoSchema,
    undo_purposes: InspirationUndoSchema,
  };

  it.each(Object.entries(responseSchemas))("parses real kb response %s through the response policy", (name, schema) => {
    const parsed = parseRequiredResponse(contract[name as keyof typeof responseSchemas], schema, `fixture ${name}`);
    expect(Object.keys(parsed as object)).not.toHaveLength(0);
  });

  it.each([
    ["categories_forbidden", 403],
    ["comments_refresh_busy", 409],
    ["comments_refresh_invalid", 400],
    ["concept_ai_hidden", 404],
    ["items_purpose_invalid", 400],
    ["purposes_forbidden", 403],
    ["error_400", 400],
    ["error_403", 403],
    ["error_404", 404],
    ["error_409", 409],
  ] as const)("reads real kb error %s through ApiClient", async (name, status) => {
    const body = contract[name];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    })));

    const error = await client().listInspirationItems("ws-1").catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ message: body.message, status, body });
    expect(errorCode(error)).toBe(body.code);
  });

  it("keeps structured 5xx messages behind the client-safe error boundary", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      message: "database stack trace", code: "internal_error",
    }), { status: 500, headers: { "Content-Type": "application/json" } })));

    const error = await client().listInspirationItems("ws-1").catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: "database stack trace", body: { code: "internal_error" } });
    expect(errorCode(error)).toBe("internal_error");
    expect(clientErrorMessage(error)).toBeUndefined();
  });

  it("enqueues once and reads the encoded comment job in the same workspace", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(contract.comments_refresh_202), { status: 202 }))
      .mockResolvedValueOnce(jsonResponse(contract.comments_job_queued))
      .mockResolvedValueOnce(jsonResponse({ status: "queued" }));
    vi.stubGlobal("fetch", fetcher);
    const api = client();
    await expect(api.refreshInspirationComments("ws", "dou/yin", "a b")).resolves.toEqual(contract.comments_refresh_202);
    await expect(api.getInspirationCommentJob("ws", "dou/yin", "a b", "job/id")).resolves.toEqual(contract.comments_job_queued);
    const url = "https://example.test/api/inspiration/items/dou%2Fyin/a%20b/comments/refresh";
    expect(fetcher.mock.calls.map(([path, init]) => [path, init.method ?? "GET", new Headers(init.headers).get("X-Workspace-ID")]))
      .toEqual([[url, "POST", "ws"], [url + "/job%2Fid", "GET", "ws"]]);
    await expect(api.refreshInspirationComments("ws", "douyin", "1")).rejects.toMatchObject({ body: { code: "response_unreadable" } });
  });

  it("replaces item categories through the encoded admin route", async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(contract.categories_replace));
    vi.stubGlobal("fetch", fetcher);

    await expect(client().updateInspirationItemCategories("ws/1", "bi/li", "video/1", ["设计", "设计/构图"]))
      .resolves.toEqual(contract.categories_replace);
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://example.test/api/inspiration/items/bi%2Fli/video%2F1/categories");
    expect(init.method).toBe("PUT");
    expect(init.body).toBe(JSON.stringify({ categories: ["设计", "设计/构图"] }));
    const headers = new Headers(init.headers);
    expect(headers.get("X-Workspace-ID")).toBe("ws/1");
    expect(headers.get("X-Workspace-Slug")).toBe("");
  });

  it("combines purpose with gallery filters and requires an undoable receipt on PUT", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(jsonResponse(contract.items_purpose))
      .mockResolvedValueOnce(jsonResponse(contract.purposes_replace))
      .mockResolvedValueOnce(jsonResponse({}));
    vi.stubGlobal("fetch", fetcher);
    const api = client();
    const list = await api.listInspirationItems("ws-1", { content_type: "video", purpose: "technique", q: "a b" });
    expect(fetcher.mock.calls[0]![0]).toBe("https://example.test/api/inspiration/items?content_type=video&purpose=technique&q=a+b");
    expect(list.purpose_counts).toEqual({ reference: 1, technique: 1 });
    expect(list.items[0]?.purposes).toEqual(["reference", "technique"]);

    await expect(api.updateInspirationItemPurposes("ws-1", "bi/li", "a b", ["reference", "technique"]))
      .resolves.toEqual(contract.purposes_replace);
    const [url, init] = fetcher.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("https://example.test/api/inspiration/items/bi%2Fli/a%20b/purposes");
    expect(init.method).toBe("PUT");
    expect(init.body).toBe(JSON.stringify({ purposes: ["reference", "technique"] }));
    expect(new Headers(init.headers).get("X-Workspace-ID")).toBe("ws-1");
    await expect(api.updateInspirationItemPurposes("ws-1", "bili", "1", ["reference"])).rejects.toThrow();
  });

  it("encodes both item path segments and only adds fallback on demand", () => {
    expect(inspirationMediaPath("bili", "video/1", "page-0")).toBe(
      "/api/inspiration/items/bili/video%2F1/media/page-0",
    );
    expect(inspirationMediaPath("bili", "video/1", "audio", true)).toBe(
      "/api/inspiration/items/bili/video%2F1/media/audio?fallback=1",
    );
    expect(inspirationMediaPath("bili", "video/1", "audio", true, "ws/1")).toBe(
      "/api/inspiration/items/bili/video%2F1/media/audio?workspace_id=ws%2F1&fallback=1",
    );
  });

  it("builds absolute desktop sources without reading tokens or calling IPC", () => {
    const setInspirationMediaAuthToken = vi.fn();
    vi.stubGlobal("window", { desktopAPI: { setInspirationMediaAuthToken } });

    const src = inspirationMediaUrl("https://example.test/", "bili", "video/1", "audio", true, "ws/1");

    expect(src).toBe("https://example.test/api/inspiration/items/bili/video%2F1/media/audio?workspace_id=ws%2F1&fallback=1");
    expect(setInspirationMediaAuthToken).not.toHaveBeenCalled();
  });

  it("keeps same-origin web media relative for cookie authentication", () => {
    expect(inspirationMediaUrl("", "bili", "video/1", "cover")).toBe(
      "/api/inspiration/items/bili/video%2F1/media/cover",
    );
  });

  it("roots item detail keys under the workspace item collection", () => {
    expect(inspirationKeys.item("ws-1", "bili", "video/1")).toEqual([
      "inspiration",
      "ws-1",
      "items",
      "detail",
      "bili",
      "video/1",
    ]);
  });

  it("accepts a nullable candidate score and pins the review workspace", async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({
      total: 1,
      items: [{
        review_id: "item:bili:video/1",
        kind: "uncertain",
        item: card(),
        candidates: [{ category: "音乐/复调", score: null }],
        pending_reason: null,
      }],
    }));
    vi.stubGlobal("fetch", fetcher);

    const result = await client().getInspirationReview("ws/1", "uncertain");
    expect(result.items[0]).toMatchObject({ kind: "uncertain", candidates: [{ score: null }] });
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://example.test/api/inspiration/review?kind=uncertain");
    const headers = new Headers(init.headers);
    expect(headers.get("X-Workspace-ID")).toBe("ws/1");
    expect(headers.get("X-Workspace-Slug")).toBe("");
  });

  it("reads heterogeneous submissions when optional sample nulls are omitted", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({
      my_pending_count: 1,
      items: [
        { record_key: "ingest:bili:video/1", state: "ok", item: card(), reject_reason: "" },
        { ...sample(), record_key: "mount:fugue:bili:video/1", concept_id: "fugue", concept_title: "复调", title: "切片" },
      ],
    })));

    const result = await client().getMyInspirationSubmissions("ws-1");
    expect(result.items).toHaveLength(2);
    expect(result.items[1]).toMatchObject({ concept_id: "fugue", state: "pending" });
  });

  it("requires an undo confirmation instead of treating HTTP 200 as success", async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({ operation_id: "op-1", undone: true }));
    vi.stubGlobal("fetch", fetcher);
    await expect(client().undoInspirationOperation("ws-1", "op/1")).resolves.toMatchObject({ undone: true });
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://example.test/api/inspiration/operations/op%2F1/undo");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ operation_id: "op-1" })));
    await expect(client().undoInspirationOperation("ws-1", "op-1")).rejects.toThrow();
  });

  it("accepts the original author object used by kb item details", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({
      ...card(),
      url: "https://example.test/item",
      author: { name: "原作者", id: "author-1", url: "https://example.test/author" },
      published_at: "2026-12-21T00:00:00Z",
      description: "详情",
      summary: "摘要",
      timeline: [],
    })));
    const result = await client().getInspirationItem("ws-1", "bili", "video/1");
    expect(result.author).toMatchObject({ name: "原作者" });
  });

  it("rejects an unreadable list rather than presenting it as a real empty gallery", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ items: null })));
    await expect(client().listInspirationItems("ws-1")).rejects.toThrow();
  });
});
