// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./client";
import { setApiInstance } from "./index";
import { inspirationKeys, inspirationMediaPath, inspirationMediaUrl } from "./labrastro-inspiration-api";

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

  it("builds absolute desktop sources without putting bearer tokens in the URL", () => {
    const client = new ApiClient("https://example.test/");
    client.setToken("secret-token");
    setApiInstance(client);
    const setInspirationMediaAuthToken = vi.fn();
    vi.stubGlobal("window", { desktopAPI: { setInspirationMediaAuthToken } });

    const src = inspirationMediaUrl("bili", "video/1", "audio", true, "ws/1");

    expect(src).toBe("https://example.test/api/inspiration/items/bili/video%2F1/media/audio?workspace_id=ws%2F1&fallback=1");
    expect(src).not.toContain("secret-token");
    expect(setInspirationMediaAuthToken).toHaveBeenCalledExactlyOnceWith("secret-token");
  });

  it("keeps same-origin web media relative for cookie authentication", () => {
    setApiInstance(new ApiClient(""));
    vi.stubGlobal("window", {});

    expect(inspirationMediaUrl("bili", "video/1", "cover")).toBe(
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
        { ...sample(), record_key: "mount:fugue:bili:video/1", concept_id: "fugue", title: "切片" },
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
