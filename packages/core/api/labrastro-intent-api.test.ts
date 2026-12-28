// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";
import { parseIntentDiscussion } from "./labrastro-intent-api";

afterEach(() => vi.unstubAllGlobals());

const client = new ApiClient("https://wiki.test");
const signal = new AbortController().signal;

it("leaves ordinary answers and unsupported or uncited discussions as text", () => {
  const discussion = {
    question: "Wait?", context: ["Done", "Approval", "Unrelated change"], sources: ["Rule"],
    options: ["wait", "now"].map(id => ({ id, label: id, benefit: "yes", cost: "delay" })),
    scenarios: [{ id: "APB", label: "Early completion", source: "derived", values: ["000", "011"] }],
    test_gap: "Ordering", open_points: [], check_ids: [],
  };
  const encode = (schema: string, sources: string[]) => JSON.stringify({ schema, discussion: { ...discussion, sources } });
  expect(parseIntentDiscussion("hello")).toBeUndefined();
  expect(parseIntentDiscussion(encode("intent.v2", ["Rule"]))).toBeUndefined();
  expect(parseIntentDiscussion(encode("intent.v1", []))).toBeUndefined();
  expect(parseIntentDiscussion(encode("intent.v1", ["Rule"]))).toEqual(discussion);
});

it("scopes reads and confirms only the pending input, rejecting a different receipt", async () => {
  const receipt = { check_id: "check", scene: "investigation", phase: "pending_confirmation",
    input_sha256: "digest", can_confirm: true, budget: { exceeded: ["db_runs"] } };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ items: [receipt] }))
    .mockResolvedValueOnce(Response.json({ ...receipt, input_sha256: "other" }))
    .mockResolvedValueOnce(Response.json({ receipt }));
  vi.stubGlobal("fetch", fetch);
  const page = await client.listIntentChecks("ws", "project", { task_id: "a/b" }, signal);
  expect(page.items[0]).toMatchObject(receipt);
  expect(fetch.mock.calls[0]![0]).toBe("https://wiki.test/api/projects/project/baseline/intent-checks?task_id=a%2Fb");
  const input = { action: "approve", input_sha256: "digest" } as const;
  const invalid = { body: { code: "response_unreadable" } };
  await expect(client.confirmIntentCheck("ws", "project", "check", input)).rejects.toMatchObject(invalid);
  const [url, options] = fetch.mock.calls[1]!;
  expect(url.endsWith("/intent-checks/check/confirm")).toBe(true);
  expect(new Headers(options.headers).get("X-Workspace-ID")).toBe("ws");
  expect(JSON.parse(options.body)).toEqual(input);
  await expect(client.getIntentCheck("ws", "project", "check", signal)).rejects.toMatchObject(invalid);
});
