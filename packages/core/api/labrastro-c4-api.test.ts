// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

afterEach(() => vi.unstubAllGlobals());

it("scopes C4 lookups to the workspace and rejects an unreadable component response", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ items: [{ status: "active" }], issue_prefix: "AC" }));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://wiki.test");
  await expect(client.getWikiC4Components("ws", "shop", "map", 2, "rules#BR-4", new AbortController().signal))
    .rejects.toMatchObject({ body: { code: "response_unreadable" } });
  const [path, init] = fetch.mock.calls[0]!;
  expect(path).toBe("https://wiki.test/api/projects/shop/baseline/c4/components?page=map&revision=2&query=rules%23BR-4");
  expect(new Headers(init.headers).get("X-Workspace-ID")).toBe("ws");
});
