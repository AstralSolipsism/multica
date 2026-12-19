import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

function stubOk(body: unknown) {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function stubChatResponse() {
  return stubOk({ message_id: "m1", task_id: "t1", created_at: "2026-08-01T00:00:00Z" });
}

afterEach(() => vi.unstubAllGlobals());

describe("Labrastro chat submissions", () => {
  it("sendChatMessage serialises the complete retry envelope through the installed override", async () => {
    const fetchMock = stubChatResponse();
    const client = new ApiClient("https://api.example.test");
    await client.sendChatMessage(
      "session-1",
      "hello",
      undefined,
      "646fed2d-71b3-4cbb-bdb3-e39675f005c3",
      { queue: true, workspace: { workspaceId: "ws-1" } },
    );

    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(init?.body as string)).toEqual({
      content: "hello",
      steer: false,
      submission_id: "646fed2d-71b3-4cbb-bdb3-e39675f005c3",
    });
    const headers = init?.headers as Record<string, string>;
    expect(headers["X-Workspace-ID"]).toBe("ws-1");
    expect(headers["X-Workspace-Slug"]).toBe("");
  });

  it("sendChatMessage omits submission_id when none is supplied", async () => {
    const fetchMock = stubChatResponse();
    await new ApiClient("https://api.example.test").sendChatMessage("session-1", "hello");
    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(init?.body as string)).toEqual({ content: "hello", steer: true });
  });

  it("sendChatMessage explicitly opts out of steering for a queued submission", async () => {
    const fetchMock = stubChatResponse();
    await new ApiClient("https://api.example.test").sendChatMessage("session-1", "next turn", undefined, undefined, { queue: true });
    expect(JSON.parse(fetchMock.mock.calls[0]![1]?.body as string)).toEqual({ content: "next turn", steer: false });
  });
});

describe("Labrastro runtime list fields", () => {
  it("degrades a malformed system_stats row without losing the others", async () => {
    stubOk([
      { id: "rt-1", name: "Kimi (box)", system_stats: { cpu_percent: 42, memory_percent: 68, captured_at: 1000, stale: false } },
      { id: "rt-2", name: "Claude (box)", system_stats: "not-a-sample" },
      { id: "rt-3", name: "Codex (box)" },
    ]);
    const runtimes = await new ApiClient("https://api.example.test").listRuntimes();
    expect(runtimes.map((r) => r.id)).toEqual(["rt-1", "rt-2", "rt-3"]);
    expect(runtimes[0]?.system_stats).toMatchObject({ cpu_percent: 42, captured_at: 1000 });
    expect(runtimes[1]?.system_stats).toBeNull();
    expect(runtimes[2]?.system_stats).toBeNull();
  });

  it("falls back to an empty list for a wholly malformed response", async () => {
    stubOk({ not: "a list" });
    await expect(new ApiClient("https://api.example.test").listRuntimes()).resolves.toEqual([]);
  });

  it("keeps member sharing alongside quota and adaptive thinking snapshots", async () => {
    const member = "123e4567-e89b-42d3-a456-426614174000";
    const quota = { provider: "codex", windows: [{ used_percent: 25 }], observed_at: 1000 };
    stubOk([
      { id: "rt-1", shared_with: [member], plan_quota: quota, thinking_adapt: { status: "available" } },
      { id: "rt-2", shared_with: "invalid", plan_quota: quota },
      { id: "rt-3" },
    ]);
    const runtimes = await new ApiClient("https://api.example.test").listRuntimes();
    expect(runtimes[0]).toMatchObject({ shared_with: [member], plan_quota: quota, thinking_adapt: { status: "available" } });
    expect(runtimes[1]).toMatchObject({ shared_with: [], plan_quota: quota });
    expect(runtimes[2]?.shared_with).toEqual([]);
  });

  it("parses thinking_adapt snapshots tolerantly", async () => {
    stubOk([
      {
        id: "rt-1",
        name: "Claude (box)",
        thinking_adapt: {
          status: "available",
          active_source: "opencode-free",
          last_latency_ms: 290,
          decisions_ok: 8,
          decisions_fallback: 1,
          since: "2026-10-21T00:00:00Z",
          updated_at: "2026-10-21T00:10:00Z",
        },
      },
      { id: "rt-2", name: "Codex (box)" },
      { id: "rt-3", name: "Kimi (box)", thinking_adapt: { status: "some-new-status", decisions_ok: 3 } },
      { id: "rt-4", name: "Pi (box)", thinking_adapt: "not-a-snapshot" },
    ]);
    const runtimes = await new ApiClient("https://api.example.test").listRuntimes();
    expect(runtimes.map((r) => r.id)).toEqual(["rt-1", "rt-2", "rt-3", "rt-4"]);
    expect(runtimes[0]?.thinking_adapt).toMatchObject({ status: "available", active_source: "opencode-free", decisions_ok: 8 });
    expect(runtimes[1]?.thinking_adapt).toBeNull();
    expect(runtimes[2]?.thinking_adapt).toMatchObject({ status: "some-new-status", decisions_ok: 3 });
    expect(runtimes[3]?.thinking_adapt).toBeNull();
  });
});
