// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";
import type { WikiDecision } from "./labrastro-wiki-agent-api";

afterEach(() => vi.unstubAllGlobals());

it("reads older Wiki turns by their original input and preserves the retry and scan identities", async () => {
  const turn = { id: "retry", input_id: "input", attempt: 2, check: true, status: "running",
    question: "Review changes", sources: ["rules@v2"], created_at: "2026-01-20T10:00:00Z" };
  const fetch = vi.fn().mockResolvedValue(Response.json({
    wiki_agent_id: "atlas", binding_epoch: 3, last_checked_at: "2026-01-20T09:00:00Z", check_task_id: "input", turns: [turn],
  }));
  vi.stubGlobal("fetch", fetch);
  const result = await new ApiClient("https://wiki.test").getWikiAgent("ws", "shop", new AbortController().signal, "older input");
  expect(result).toMatchObject({ binding_epoch: 3, check_task_id: "input", turns: [turn] });
  const [path, init] = fetch.mock.calls[0]!;
  expect(path).toBe("https://wiki.test/api/projects/shop/wiki-agent?before=older%20input");
  expect(init.method ?? "GET").toBe("GET");
  expect(new Headers(init.headers).get("X-Workspace-ID")).toBe("ws");
});

it("rejects uncited answers and mismatched Wiki Agent decisions in the selected workspace", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({
    wiki_agent_id: "agent", binding_epoch: 2,
    turns: [{ id: "turn", question: "Why?", status: "completed", answer: "Yes", sources: [], created_at: "now" }],
  })).mockResolvedValueOnce(Response.json({ id: "other" }));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://wiki.test");
  const unreadable = { body: { code: "response_unreadable" } };
  await expect(client.getWikiAgent("ws", "shop", new AbortController().signal)).rejects.toMatchObject(unreadable);
  await expect(client.decideWikiProposal("ws", "shop", "proposal", { decision: "effective" })).rejects.toMatchObject(unreadable);
  const [path, init] = fetch.mock.calls[1]!;
  expect(path).toBe("https://wiki.test/api/projects/shop/wiki-agent/proposals/proposal/decide");
  expect(new Headers(init.headers).get("X-Workspace-ID")).toBe("ws");
});

it("does not present an empty required list as an eligibility-only scope", async () => {
  const approved_pending = {
    revision_number: 2, version_state: "approved_pending",
    applies_to_scope: { kind: "bound_issues", issue_ids: ["a"], required_issue_ids: [] },
  };
  vi.stubGlobal("fetch", async () => Response.json([{ id: "c", clause_key: "BR-4", approved_pending }]));
  const [clause] = await new ApiClient("https://wiki.test").listWikiClauses("ws", "shop", "rules");
  expect(clause?.approved_pending?.applies_to_scope).toBeNull();
});

it("sends explicit approval conditions and confirms the exact activated version", async () => {
  const approval: WikiDecision = {
    decision: "approved_pending", applies_to_scope: { kind: "bound_issues", issue_ids: ["a"], required_issue_ids: ["a"] },
    activation_rule: "on_bound_issues_done",
  };
  const pending = {
    id: "v2", revision_number: 2, version_state: "approved_pending",
    activation_progress: { changes: 1, done: 0 }, issue_identifiers: ["EX-1"], ...approval,
  };
  const row = { id: "c", clause_key: "BR-4", approved_pending: pending, can_decide: true };
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ id: "p", approvals: [pending] }))
    .mockResolvedValueOnce(Response.json([row]))
    .mockResolvedValueOnce(Response.json({ ...row, effective: { ...pending, id: "v3", version_state: "effective" } }));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://wiki.test");
  const receipt = await client.decideWikiProposal("ws", "shop", "p", approval);
  expect(receipt.approvals?.[0]?.applies_to_scope).toEqual(approval.applies_to_scope);
  expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual(approval);
  const [clause] = await client.listWikiClauses("ws", "shop", "rules");
  expect(clause?.approved_pending).toMatchObject({ activation_progress: { changes: 1, done: 0 }, applies_to_scope: approval.applies_to_scope });
  await expect(client.activateWikiClause("ws", "shop", "c", "v2")).rejects.toMatchObject({ body: { code: "response_unconfirmed" } });
  expect(JSON.parse(fetch.mock.calls[2]![1].body)).toEqual({ clause_version_id: "v2" });
});

it("queues only the shared projection and preserves the originating task on proposal lookup", async () => {
  const input = { page_slug: "rules", section: "BR-4", to_revision: 3, question: "Propose",
    intent_proposal: { binding_epoch: 5, content_markdown: "Reviewed body", reason: "Published rule" } };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ task_id: "run" }, { status: 202 }))
    .mockResolvedValueOnce(Response.json([{ id: "proposal", task_id: "run", page_slug: "rules", section: "BR-4",
      status: "pending", base_revision_number: 3, reason: "Published rule", content_markdown: "Reviewed body" }]));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://wiki.test");
  expect(await client.askWikiAgent("ws", "shop", input)).toEqual({ task_id: "run" });
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0]![0]).toBe("https://wiki.test/api/projects/shop/wiki-agent/sessions");
  expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual(input);
  expect(await client.wikiAgentProposals("ws", "shop", new AbortController().signal)).toMatchObject([{ task_id: "run" }]);
});
