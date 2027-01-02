// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./client";
import { dropRevokedWikiChecks, workspaceWikiChecksKey, workspaceWikiChecksOptions } from "../projects/wiki-checks-queries";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("listWorkspaceWikiChecks", () => {
  it("parses workspace wiki check summaries and sends workspace scope header", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          items: [
            {
              project_id: "proj-1",
              project_title: "Spring Launch",
              project_icon: null,
              wiki_agent_id: "agent-nova",
              binding_epoch: 2,
              checkin_enabled: false,
              checkin_interval_seconds: 14400,
              last_checked_at: "2027-01-02T08:32:00Z",
              check_task_id: null,
              failures: 0,
              needs_attention: false,
              can_manage: true,
              latest_check: {
                task_id: "task-1",
                input_id: "input-1",
                status: "completed",
                attempt: 2,
                created_at: "2027-01-02T08:15:00Z",
                sources: ["rules#BR-4@v3"],
                conclusion: "Broken ref found in delivery spec.",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new ApiClient("https://wiki.test");
    client.setToken("tok");
    const res = await client.listWorkspaceWikiChecks("ws-1");
    expect(res.items).toHaveLength(1);
    expect(res.items[0]?.project_id).toBe("proj-1");
    expect(res.items[0]?.latest_check?.conclusion).toBe("Broken ref found in delivery spec.");

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://wiki.test/api/engineering/wiki-checks");
    expect((init.headers as Record<string, string>)["X-Workspace-ID"]).toBe("ws-1");
  });

  it("removes revoked projects from cached workspace wiki checks immediately", () => {
    const qc = new QueryClient();
    const key = workspaceWikiChecksKey("ws-1", "user-1");
    qc.setQueryData(key, {
      items: [
        {
          project_id: "proj-revoked",
          project_title: "Secret",
          wiki_agent_id: "a1",
          binding_epoch: 1,
          checkin_enabled: false,
          checkin_interval_seconds: 14400,
          failures: 0,
          needs_attention: false,
          can_manage: false,
        },
        {
          project_id: "proj-visible",
          project_title: "Public",
          wiki_agent_id: "a2",
          binding_epoch: 1,
          checkin_enabled: true,
          checkin_interval_seconds: 3600,
          failures: 0,
          needs_attention: false,
          can_manage: true,
        },
      ],
    });

    dropRevokedWikiChecks(qc, "ws-1", "proj-revoked");

    const updated = qc.getQueryData<{ items: { project_id: string }[] }>(key);
    expect(updated?.items.map((item) => item.project_id)).toEqual(["proj-visible"]);
  });

  it("parses valid empty lists and rejects malformed payloads as response_unreadable", async () => {
    const client = new ApiClient("https://wiki.test");
    client.setToken("tok");

    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    ));
    await expect(client.listWorkspaceWikiChecks("ws-1")).resolves.toEqual({ items: [] });

    for (const payload of [{}, null, { items: [{ project_id: 123 }] }]) {
      vi.stubGlobal("fetch", vi.fn(async () =>
        new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } }),
      ));
      await expect(client.listWorkspaceWikiChecks("ws-1")).rejects.toMatchObject({
        body: expect.objectContaining({ code: "response_unreadable" }),
      });
    }
  });

  it("polls at 2s only for non-terminal latest_check statuses and 15s when check_task_id is retained on terminal/empty rows", () => {
    const opts = workspaceWikiChecksOptions("ws-1", "u-1");
    const interval = opts.refetchInterval as (query: { state: { data?: { items: unknown[] } } }) => number | false;
    const makeItem = (status: string | null, checkTaskId: string | null) => ({
      project_id: "p1",
      project_title: "P1",
      wiki_agent_id: "a1",
      binding_epoch: 1,
      checkin_enabled: false,
      checkin_interval_seconds: 14400,
      check_task_id: checkTaskId,
      failures: 0,
      needs_attention: false,
      can_manage: false,
      latest_check: status
        ? {
            task_id: "t1",
            input_id: "i1",
            status,
            attempt: 1,
            created_at: "2027-01-02T08:00:00Z",
            sources: ["rules#BR-1@v1"],
            conclusion: "",
          }
        : null,
    });

    expect(interval({ state: { data: undefined } })).toBe(false);
    expect(interval({ state: { data: { items: [] } } })).toBe(false);
    expect(interval({ state: { data: { items: [makeItem("running", "task-1")] } } })).toBe(2000);
    expect(interval({ state: { data: { items: [makeItem("queued", null)] } } })).toBe(2000);
    expect(interval({ state: { data: { items: [makeItem("completed", "task-1")] } } })).toBe(15000);
    expect(interval({ state: { data: { items: [makeItem("failed", "task-1")] } } })).toBe(15000);
    expect(interval({ state: { data: { items: [makeItem("cancelled", "task-1")] } } })).toBe(15000);
    expect(interval({ state: { data: { items: [makeItem(null, "task-1")] } } })).toBe(15000);
  });
});
