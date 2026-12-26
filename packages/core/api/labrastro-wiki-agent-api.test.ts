// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

afterEach(() => vi.unstubAllGlobals());

it("rejects uncited answers and mismatched Wiki Agent decisions in the selected workspace", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({
    wiki_agent_id: "agent", binding_epoch: 2,
    turns: [{ id: "turn", question: "Why?", status: "completed", answer: "Yes", sources: [], created_at: "now" }],
  })).mockResolvedValueOnce(Response.json({ id: "other" }));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://wiki.test");
  const unreadable = { body: { code: "response_unreadable" } };
  await expect(client.getWikiAgent("ws", "shop", new AbortController().signal)).rejects.toMatchObject(unreadable);
  await expect(client.decideWikiProposal("ws", "shop", "proposal", "effective")).rejects.toMatchObject(unreadable);
  const [path, init] = fetch.mock.calls[1]!;
  expect(path).toBe("https://wiki.test/api/projects/shop/wiki-agent/proposals/proposal/decide");
  expect(new Headers(init.headers).get("X-Workspace-ID")).toBe("ws");
});
