// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { releaseWarnings } from "./labrastro-release-gate-api";
import { ApiClient } from "./client";

// The wiki surface rides the shared labrastro transport; pin request shapes
// and payload serialization for the write paths.
function stub(body: Record<string, unknown>, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }),
  );
}

const workspaceHeaders = { "X-Workspace-ID": "ws-1", "X-Workspace-Slug": "" };

afterEach(() => vi.unstubAllGlobals());

describe("release gates", () => {
  it("reads filtered audit snapshots by GET without treating unreadable history as an empty result", async () => {
    const patch = { pull_request_id: "p", number: 9, head_sha: "abc", base_sha: "def",
      check_id: "comparison", boundary_status: "passed_with_unknowns", test_evidence: [{
        source: "review_attested", stage_kind: "re_review", actor_type: "agent", actor_id: "a",
        id: "file", kind: "attachment", verdict_id: "r", accepted: true, test_passed: true,
      }] };
    const entry = { operation: "managed_merge", release_gate_mode: "observe", allowed: true,
      pull_request_id: "p", head_sha: "abc", base_sha: "def", created_at: "2026-01-04T10:00:00Z", missing_items: [] };
    const transport = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify([{ ...entry, patches: [patch] }, entry])))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ ...entry, patches: [{}] }])));
    vi.stubGlobal("fetch", transport);
    const api = new ApiClient("https://example.test");
    await expect(api.getIssueReleaseHistory("ws-1", "i")).resolves.toMatchObject([{ patches: [patch] }, { patches: [] }]);
    expect(transport).toHaveBeenCalledExactlyOnceWith("https://example.test/api/issues/i/release-check?history=true",
      expect.objectContaining({ cache: "no-store", headers: expect.objectContaining(workspaceHeaders) }));
    expect(transport.mock.lastCall?.[1]?.method ?? "GET").toBe("GET");
    await expect(api.getIssueReleaseHistory("ws-1", "i")).rejects.toMatchObject({ body: { code: "response_unreadable" } });
  });

  it("preserves actionable conflicts and recognizes warnings on partial batches", async () => {
    const item = { code: "tests_missing", detail: "No result", recovery_action: "Run tests" };
    const ci = { source: "ci", clause_id: "c", component_fqn: "api", test: "orders", name: "orders", ordinal: 1,
      accepted: false, status: "completed", conclusion: "skipped", snapshot_fetched_at: "2026-10-01T12:00:00Z" };
    const gap = { source: "ci", accepted: false, test: "orders", reason: "missing_execution", recovery_action: "Upload JUnit" };
    const decision = { patches: [{ pull_request_id: "pr", number: 1, head_sha: "a", base_sha: "b",
      test_evidence: [ci, gap, { source: "future", accepted: true }] }], code: "release_gate_blocked", release_gate_mode: "enforce", allowed: false,
      missing_items: [item], platform_merge_boundary_notice: "External merges are audited" };
    const transport = vi.fn().mockReturnValueOnce(stub(decision, 409)).mockReturnValueOnce(stub({ code: "other" }, 409))
      .mockReturnValueOnce(stub({ allowed: true })).mockReturnValueOnce(stub({}));
    vi.stubGlobal("fetch", transport);
    const api = new ApiClient("https://example.test");
    const target = { pull_request_id: "pr", expected_head_sha: "a", expected_base_sha: "b" };
    await expect(api.checkIssueRelease("ws-1", "i", target)).resolves.toMatchObject({
      allowed: false, missing_items: [item], patches: [{ test_evidence: [ci, gap, { source: "unknown", accepted: false }] }],
    });
    expect(transport.mock.calls[0]?.[1]?.body).toEqual(JSON.stringify(target));
    await expect(api.checkIssueRelease("ws-1", "i", target)).rejects.toMatchObject({ status: 409 });
    await expect(api.checkIssueRelease("ws-1", "i", target)).rejects.toMatchObject({ body: { code: "response_unreadable" } });
    await expect(api.releasePolicy("ws-1", "p", { require_qa: false })).rejects.toMatchObject({ body: { code: "response_unconfirmed" } });
    transport.mockReturnValueOnce(stub(decision, 409));
    await expect(api.checkIssueRelease("ws-1", "i", target, true)).resolves.toMatchObject({ allowed: false });
    expect(transport).toHaveBeenLastCalledWith(
      "https://example.test/api/issues/i/release-check?pull_request_id=pr&expected_head_sha=a&expected_base_sha=b",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(transport.mock.lastCall?.[1]?.method ?? "GET").toBe("GET");
    const warning = { ...decision, release_gate_mode: "warn", allowed: true };
    transport.mockReturnValueOnce(stub({ updated: 1, results: [
      { issue_id: "1", outcome: "skipped", release_check: decision },
      { issue_id: "2", identifier: "APP-2", outcome: "updated", release_check: warning },
    ] }));
    expect(releaseWarnings(await api.batchUpdateIssues(["1", "2"], { status: "done" }))).toEqual([{ ...item, identifier: "APP-2" }]);
  });
});

describe("wiki api methods", () => {
  it("keeps unfamiliar verdicts readable and never assumes current approval", async () => {
    const item = {
      id: "v", pull_request_id: "pr", stage_kind: "qa", verdict: "approved", validity: "future",
      latest: true, head_sha: "abc", base_sha: "def", created_at: "2026-10-01T12:00:00Z",
      clause_versions: [], affected_clauses: [], incremental_recheck_paths: [],
    };
    const historical = { ...item, historical: true, latest: false, validity: "missing", qa_record: { request_recheck: true } };
    const scoped = { ...item, validity: "valid", qa_record: { recheck_of: "request" }, reviewed_paths: ["api/order.go"] };
    const restricted = { ...item, validity: "valid", qa_recheck_restricted: true };
    const patch = { pull_request_id: "pr", number: 5, state: "open", repository: "example.org/team/shop" };
    const fetchMock = vi.fn().mockReturnValueOnce(stub({ patches: [patch], items: [item, scoped, restricted, historical] }))
      .mockReturnValueOnce(stub({ patches: [], items: [{}] }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient("https://example.test");
    await expect(api.getIssueReviewVerdicts("ws-1", "i")).resolves.toMatchObject({
      patches: [patch], items: [{ verdict: "approved", validity: "unknown", historical: false }, scoped, restricted, historical],
    });
    expect(fetchMock.mock.calls[0]?.[0]).toContain("/api/issues/i/verdicts");
    await expect(api.getIssueReviewVerdicts("ws-1", "i")).rejects.toMatchObject({ body: { code: "response_unreadable" } });
  });

  it("keeps an absent boundary report distinct from a malformed one", async () => {
    const report = { status: "passed", head_sha: "head", c4_page_slug: "design", c4_revision_number: 3,
      allowed_count: 0, forbidden_count: 0, unknown_count: 0, uncovered_count: 0, findings: [] };
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response("null"))
      .mockReturnValueOnce(stub(report))
      .mockReturnValueOnce(stub({ ...report, findings: [{}] }))
      .mockReturnValueOnce(stub({ ...report, binding_candidates: [{ hits: [{}] }] }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient("https://example.test");
    await expect(api.getIssueBoundaryCheck("ws-1", "issue")).resolves.toBeNull();
    expect(fetchMock.mock.calls[0]?.[0]).toContain("/api/issues/issue/boundary-checks");
    await expect(api.getIssueBoundaryCheck("ws-1", "issue")).resolves.toMatchObject({ binding_candidates: [], additional_reports: [] });
    await expect(api.getIssueBoundaryCheck("ws-1", "issue")).rejects.toMatchObject({ body: { code: "response_unreadable" } });
    await expect(api.getIssueBoundaryCheck("ws-1", "issue")).rejects.toMatchObject({ body: { code: "response_unreadable" } });
  });

  it("preserves scope and recovery evidence per comparison, including additional reports", async () => {
    const base = { head_sha: "head", c4_page_slug: "design", c4_revision_number: 3,
      allowed_count: 0, forbidden_count: 0, unknown_count: 0, uncovered_count: 0, findings: [] };
    const outside = { ...base, status: "not_applicable", changed_paths: ["guide.md"],
      boundary_scope: { repository: "example.org/team/docs", reason: "repository_out_of_scope" } };
    const mixed = { ...base, status: "passed_with_unknowns", uncovered_count: 1,
      boundary_scope: { excluded_paths: ["notes.md"] },
      findings: [{ kind: "uncovered", file: "", rule: "invalid_boundary_scope",
        missing_basis: "Invalid root", recovery_action: "Correct the path" }] };
    const report = { ...outside, additional_reports: [mixed, { ...outside, status: "future" }] };
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(stub(report)));
    await expect(new ApiClient("https://example.test").getIssueBoundaryCheck("ws-1", "i")).resolves.toMatchObject({
      ...outside, additional_reports: [mixed, { status: "unknown" }],
    });
  });

  it("reads pending issues with their selected comments and rejects malformed comments", async () => {
    const issue = { id: "i", identifier: "OL-1", title: "Review", status: "blocked", parent_issue_id: null };
    const comment = { type: "comment", id: "c", actor_type: "member", actor_id: "m", created_at: "2026-10-01T00:00:00Z" };
    const fetchMock = vi.fn().mockReturnValueOnce(stub({ issues: [{ ...issue, comment }] }))
      .mockReturnValueOnce(stub({ issues: [{ ...issue, comment: {} }] }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient("https://example.test");
    await expect(api.getProjectEngineeringPending("ws-1", "p")).resolves.toMatchObject({ issues: [{ ...issue, comment }] });
    expect(fetchMock.mock.calls[0]?.[0]).toContain("/api/projects/p/engineering/pending");
    await expect(api.getProjectEngineeringPending("ws-1", "p")).rejects.toMatchObject({ body: { code: "response_unreadable" } });
  });

  it("posts a page create with the wire payload", async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      stub({ page: { id: "00000000-0000-4000-8000-000000000001", slug: "overview", title: "T", position: 0, current_revision_number: 1 }, revision: { id: "00000000-0000-4000-8000-000000000002", page_id: "00000000-0000-4000-8000-000000000001", revision_number: 1, revision_kind: "create", title: "T", slug: "overview", created_by_type: "member", created_by_id: "00000000-0000-4000-8000-000000000009", created_at: "2026-11-12T00:00:00Z" }, rebased: false }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient("https://example.test");

    const result = await api.createProjectWikiPage("ws-1", "p-1", {
      title: "T", slug: "overview", contentMarkdown: "# T", sourceIssueId: "00000000-0000-4000-8000-000000000009",
    });
    expect(result?.page.slug).toBe("overview");
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(fetchMock.mock.calls[0]?.[0]).toContain("/api/projects/p-1/baseline/pages");
    expect(JSON.parse(init.body as string)).toEqual({
      title: "T", slug: "overview", parent: undefined, after: undefined,
      content_markdown: "# T", change_summary: undefined, source_issue_id: "00000000-0000-4000-8000-000000000009",
    });
  });

  it("puts a section write with the base revision", async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      stub({ page: { id: "00000000-0000-4000-8000-000000000001", slug: "a", title: "A", position: 0, current_revision_number: 5 }, revision: { id: "00000000-0000-4000-8000-000000000003", page_id: "00000000-0000-4000-8000-000000000001", revision_number: 6, revision_kind: "content", title: "A", slug: "a", created_by_type: "member", created_by_id: "00000000-0000-4000-8000-000000000009", created_at: "2026-11-12T00:00:00Z" }, rebased: true }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient("https://example.test");

    const result = await api.writeProjectWikiPage("ws-1", "p-1", "a", {
      baseRevisionNumber: 4, section: "分层", contentMarkdown: "new body",
    });
    expect(result?.rebased).toBe(true);
    const url = fetchMock.mock.calls[0]?.[0] as string;
    expect(url).toContain("/api/projects/p-1/baseline/pages/a/content");
    expect(JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string)).toEqual({
      base_revision_number: 4, content_markdown: "new body", section: "分层",
      delete_section: undefined, change_summary: undefined, source_issue_id: undefined,
    });
  });

  it("serializes a move with parent null for root", async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      stub({ page: { id: "00000000-0000-4000-8000-000000000001", slug: "a", title: "A", position: 0, current_revision_number: 2 }, revision: { id: "00000000-0000-4000-8000-000000000003", page_id: "00000000-0000-4000-8000-000000000001", revision_number: 3, revision_kind: "move", title: "A", slug: "a", created_by_type: "member", created_by_id: "00000000-0000-4000-8000-000000000009", created_at: "2026-11-12T00:00:00Z" }, rebased: false }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient("https://example.test");

    await api.moveProjectWikiPage("ws-1", "p-1", "a", { baseRevisionNumber: 2, parent: null });
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string).parent).toBeNull();
  });

  it("requests links, backlinks and related issues together", async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      stub({ page: { id: "00000000-0000-4000-8000-000000000001", slug: "a", title: "A", position: 0, current_revision_number: 1 }, revision: { id: "00000000-0000-4000-8000-000000000002", page_id: "00000000-0000-4000-8000-000000000001", revision_number: 1, revision_kind: "create", title: "A", slug: "a" }, content_markdown: "" }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient("https://example.test");

    await api.getProjectWikiPage("ws-1", "p-1", "a", { with: ["links", "backlinks", "related_issues"] });
    const url = fetchMock.mock.calls[0]?.[0] as string;
    expect(url).toContain("with=links%2Cbacklinks%2Crelated_issues");
  });

  it("propagates workspace headers", async () => {
    const fetchMock = vi.fn().mockImplementation(() => stub({ pages: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient("https://example.test");
    await api.getProjectWikiTree("ws-1", "p-1", { sections: true, includeInitialPage: true, initialPage: "overview" });
    const url = fetchMock.mock.calls[0]?.[0] as string;
    expect(url).toContain("sections=true");
    expect(url).toContain("include_initial_page=true");
    expect(url).toContain("initial_page=overview");
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(init.headers).get("X-Workspace-ID")).toBe(workspaceHeaders["X-Workspace-ID"]);
  });

});

it("keeps clause rows across server versions and falls back on malformed lists", async () => {
  const row = { id: "c", clause_key: "BR-1" };
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify([
      { ...row, versions: [{ revision_number: 2, version_state: "draft" }] },
      { ...row, versions: null, effective: { revision_number: 1, version_state: "future" } },
    ])))
    .mockReturnValueOnce(stub({ invalid: true })));
  const api = new ApiClient("https://example.test");
  await expect(api.listWikiClauses("ws", "project", "rules")).resolves.toMatchObject([
    { versions: [{ version_state: "draft" }], approved_pending: null },
    { versions: [], effective: { version_state: "unknown" } },
  ]);
  await expect(api.listWikiClauses("ws", "project", "rules")).resolves.toEqual([]);
});
