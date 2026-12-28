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

const receipt = { check_id: "check", scene: "investigation", phase: "pending_confirmation",
  input_sha256: "digest", can_confirm: true, budget: { exceeded: ["db_runs"] } };
const invalid = { body: { code: "response_unreadable" } };
const contract = {
  origin: { page_slug: "rules", section: "BR-4", revision_number: 3, clause_id: "rule" },
  schema: "intent.v2", spec_sha256: "spec", event_sha256: "events",
};

function responses(...bodies: unknown[]) {
  const fetch = vi.fn();
  for (const body of bodies) fetch.mockResolvedValueOnce(Response.json(body));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

it("omits absent filters and accepts nil lists and new receipt enums", async () => {
  const fetch = responses({ items: [{ ...receipt, phase: "new", scene: "new" }] }, { items: null });
  const page = await client.listIntentChecks("ws", "project", { task_id: "a/b", clause_id: undefined, cursor: "" }, signal);
  expect(page.items[0]).toMatchObject({ phase: "unknown", scene: "unknown" });
  expect(fetch.mock.calls[0]![0]).toBe("https://wiki.test/api/projects/project/baseline/intent-checks?task_id=a%2Fb");
  expect((await client.listIntentChecks("ws", "project", { task_id: undefined }, signal)).items).toEqual([]);
  expect(fetch.mock.calls[1]![0]).toBe("https://wiki.test/api/projects/project/baseline/intent-checks");
});

it("reads a clause model without a selected policy and rejects missing origins", async () => {
  const fetch = responses({ ...contract, policies: null, diagnostics: null }, {});
  const read = () => client.getIntentModel("ws", "project", { page_slug: "rules", section: "BR-4", to_revision: 3 }, signal);
  await expect(read()).resolves.toMatchObject({ ...contract, policies: [], required_lanes: [], diagnostics: [] });
  expect(fetch.mock.calls[0]![0]).toContain("/intent-model?page=rules&section=BR-4&revision=3");
  await expect(read()).rejects.toMatchObject(invalid);
});

it("keeps sparse and future findings readable but rejects a report for another check", async () => {
  const report = { receipt, contract: { ...contract, policy: "", contract_snapshot_sha256: null },
    patch: { commit_sha: "sha", head_sha: null, base_sha: "" }, validity: null, recovery_action: "",
    results: [{ id: "r", attempt: 1, reused_result_id: "", findings: [
      { source: "future", lane: "future", status: "future", policy: null, omissions: null },
    ] }] };
  responses(report, { ...report, receipt: { ...receipt, check_id: "other" } }, { receipt });
  const read = () => client.getIntentCheck("ws", "project", "check", signal);
  await expect(read()).resolves.toMatchObject({ contract: { schema: "intent.v2" }, validity: [], results: [{ findings: [
    { source: "unknown", lane: "unknown", status: "unverified", trace_id: "", omissions: [] },
  ] }] });
  await expect(read()).rejects.toMatchObject(invalid);
  await expect(read()).rejects.toMatchObject(invalid);
});

it("confirms only the selected check and input together", async () => {
  const queued = { ...receipt, phase: "queued", can_confirm: false };
  const fetch = responses(queued, { ...queued, check_id: "other" }, { ...queued, input_sha256: "other" });
  const input = { action: "approve", input_sha256: "digest" } as const;
  const confirm = () => client.confirmIntentCheck("ws", "project", "check", input);
  await expect(confirm()).resolves.toMatchObject(queued);
  const [url, options] = fetch.mock.calls[0]!;
  expect(url.endsWith("/intent-checks/check/confirm")).toBe(true);
  expect(new Headers(options.headers).get("X-Workspace-ID")).toBe("ws");
  expect(JSON.parse(options.body)).toEqual(input);
  await expect(confirm()).rejects.toMatchObject(invalid);
  await expect(confirm()).rejects.toMatchObject(invalid);
});
