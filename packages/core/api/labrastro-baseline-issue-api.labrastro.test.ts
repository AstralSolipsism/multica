// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

const api = new ApiClient("https://example.test");

function respond(body: unknown) {
  const mock = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body)));
  vi.stubGlobal("fetch", mock);
  return mock;
}

afterEach(() => vi.unstubAllGlobals());

it("writes an explicit null for unlink and rejects a malformed response", async () => {
  const request = respond({ thread: null, deleted: true });
  expect(await api.bindProjectWikiThreadIssue("ws", "project", "thread", null)).toEqual({ thread: null, deleted: true });
  const [url, options] = request.mock.calls[0]!;
  expect(url).toContain("/api/projects/project/baseline/threads/thread/issue");
  expect(options.method).toBe("PATCH");
  expect(JSON.parse(options.body as string)).toEqual({ issue_id: null });

  respond({ thread: null, deleted: "true" });
  expect(await api.bindProjectWikiThreadIssue("ws", "project", "thread", null)).toBeNull();
});

it("reads validated references at their current section and rejects malformed items", async () => {
  const request = respond({ items: [{
    thread_id: "thread", issue_id: "issue", page_id: "page-id", page_slug: "architecture", page_title: "Architecture",
    anchor_kind: "text", section_anchor: "Current §", section_title: "Current", quote_exact: "needle",
    anchor_state: "moved", resolved_at: null, updated_at: "now",
  }] });
  expect(await api.getProjectWikiIssueRefs("ws", "project", "issue")).toMatchObject({
    items: [{ threadId: "thread", issueId: "issue", pageSlug: "architecture", sectionAnchor: "Current §", anchorState: "moved" }],
  });
  expect(request.mock.calls[0]?.[0]).toContain("/api/projects/project/baseline/issue-threads?issue_id=issue");

  respond({ items: [{ issue_id: "issue" }] });
  expect(await api.getProjectWikiIssueRefs("ws", "project", "issue")).toBeNull();
});
