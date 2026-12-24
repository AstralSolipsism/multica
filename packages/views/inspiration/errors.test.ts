// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError } from "@multica/core/api";
import { inspirationErrorMessage } from "./errors";

afterEach(() => vi.unstubAllGlobals());

describe("inspirationErrorMessage", () => {
  it.each([
    {
      name: "proxy not-configured 403",
      status: 403,
      body: { code: "inspiration_not_configured", error: "Inspiration is not configured" },
      expected: "本地兜底",
    },
    {
      name: "proxy English 403",
      status: 403,
      body: { error: "Forbidden" },
      expected: "本地兜底",
    },
    {
      name: "empty 400",
      status: 400,
      expected: "本地兜底",
    },
    {
      name: "non-JSON 400",
      status: 400,
      raw: "Bad Request",
      expected: "本地兜底",
    },
    {
      name: "KB Chinese business 400",
      status: 400,
      body: { code: "invalid_category", message: "分类定义不完整" },
      expected: "分类定义不完整",
    },
    {
      name: "admin-required 403",
      status: 403,
      body: { code: "admin_required" },
      expected: "仅管理员",
    },
    {
      name: "KB 500",
      status: 500,
      body: { code: "internal_error", message: "数据库堆栈" },
      expected: "本地兜底",
    },
  ])("maps a real ApiClient $name without leaking server details", async ({ status, body, raw, expected }) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      raw ?? (body === undefined ? null : JSON.stringify(body)),
      {
        status,
        headers: { "Content-Type": raw === undefined ? "application/json" : "text/plain" },
      },
    )));

    const error = await new ApiClient("https://example.test").listInspirationItems("ws-1")
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(ApiError);
    expect(inspirationErrorMessage(error, "本地兜底", "仅管理员")).toBe(expected);
  });
});
