// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

const binding = {
  origin: "clause_binding",
  id: "binding-1",
  issue_id: "issue-1",
  issue_project_id: "project-1",
  target_project_id: "project-2",
  clause_id: "clause-1",
  clause_key: "BR-1",
  title: "Release rule",
  page_slug: "rules",
  page_title: "Rules",
  section_anchor: "BR-1",
  relation_kind: "changes",
  basis_clause_version_id: "version-1",
  target_clause_version_id: "version-2",
  basis: { id: "version-1", revision_number: 1, version_state: "effective" },
  target: { id: "version-2", revision_number: 2, version_state: "approved_pending" },
};

function response(body: unknown) {
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
}

afterEach(() => vi.unstubAllGlobals());

it("parses bindings and keeps restricted counts without parsing revision sources as bindings", async () => {
  const fetchMock = vi.fn().mockReturnValue(response({
    items: [binding, { ...binding, historical: "unknown" }, { origin: "revision_source", issue_id: "issue-1", page_id: "page-1" }],
    restricted_count: 2,
  }));
  vi.stubGlobal("fetch", fetchMock);
  const api = new ApiClient("https://example.test");

  await expect(api.getIssueClauseBindings("ws", "issue-1")).resolves.toEqual({
    items: [expect.objectContaining({
      id: "binding-1", relationKind: "changes", basisVersionId: "version-1",
      basis: { id: "version-1", revisionNumber: 1, versionState: "effective" },
      sectionAnchor: "BR-1", historical: false,
    })],
    restrictedCount: 2,
  });
  expect(fetchMock.mock.calls[0]?.[0]).toContain("/api/issues/issue-1/baseline-bindings");
  expect(new Headers((fetchMock.mock.calls[0]?.[1] as RequestInit).headers).get("X-Workspace-ID")).toBe("ws");
});

it("reads authorized delivery receipts without assembling the current preview", async () => {
  const receipt = {
    id: "receipt", task_id: "run", issue_project_id: "previous", workflow_step: "qa", snapshot_sha256: "digest",
    assembled_clauses: [{ clause_key: "BR-4", revision_number: 2 }], omitted_clauses: [],
  };
  const fetchMock = vi.fn().mockReturnValueOnce(response({ receipts: [receipt] }))
    .mockReturnValueOnce(response({ receipts: [{ ...receipt, assembled_clauses: "invalid" }] }));
  vi.stubGlobal("fetch", fetchMock);
  const api = new ApiClient("https://example.test");
  await expect(api.getIssueContractReceipts("ws", "task")).resolves.toEqual([receipt]);
  expect(fetchMock.mock.calls[0]?.[0]).toBe("https://example.test/api/issues/task/contract-context");
  await expect(api.getIssueContractReceipts("ws", "task")).rejects.toThrow("Unreadable response");
});

it("serializes create, update and unbind requests", async () => {
  const fetchMock = vi.fn().mockImplementation(() => response({}));
  vi.stubGlobal("fetch", fetchMock);
  const api = new ApiClient("https://example.test");
  const data = {
    projectId: "project-2", clauseId: "clause-1", relationKind: "changes" as const,
    basisVersionId: "version-1", targetVersionId: "version-2",
  };

  await api.createIssueClauseBinding("ws", "issue-1", data);
  await api.updateIssueClauseBinding("ws", "issue-1", "binding-1", data);
  await api.deleteIssueClauseBinding("ws", "issue-1", "binding-1");

  const expectedBody = {
    project_id: "project-2", clause_id: "clause-1", relation_kind: "changes",
    basis_clause_version_id: "version-1", target_clause_version_id: "version-2",
  };
  expect(fetchMock.mock.calls.map((call) => (call[1] as RequestInit).method)).toEqual(["POST", "PUT", "DELETE"]);
  expect(JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string)).toEqual(expectedBody);
  expect(JSON.parse((fetchMock.mock.calls[1]?.[1] as RequestInit).body as string)).toEqual({ id: "binding-1", ...expectedBody });
  expect(fetchMock.mock.calls[2]?.[0]).toContain("/api/issues/issue-1/baseline-bindings/binding-1");
});

it("keeps traceability scoped to the selected clause and rejects incomplete rows", async () => {
  const current = "needs_confirmation";
  const fetchMock = vi.fn().mockReturnValueOnce(response({
    items: [{ clause_key: "BR-1", current_applicability: current, bindings: [{
      ...binding, issue_identifier: "APP-1", issue_title: "Checkout", issue_status: "todo", current_applicability: current,
      cells: { implementation: current, tests: "unverified", review: current, qa: "future" },
      verdicts: [{
        id: "approval", pull_request_id: "pr", stage_kind: "qa", verdict: "approved", latest: true, validity: "valid",
        head_sha: "head", base_sha: "base", created_at: "2026-10-01T00:00:00Z", source_mismatch: true,
        clause: { page_slug: "rules", revision_number: 1, section_anchor: "BR-1" },
        evidence_refs: [{ id: "log", kind: "attachment", test_passed: true, unavailable: true }],
      }],
    }] }], restricted_cross_project_count: 1,
  })).mockReturnValueOnce(response({ items: [{ clause_key: "BR-1" }] }));
  vi.stubGlobal("fetch", fetchMock);
  const api = new ApiClient("https://example.test");
  const result = await api.getTraceability("ws", "project-2", "rules#BR-1");
  expect(fetchMock.mock.calls[0]?.[0]).toContain("/baseline/traceability?clause=rules%23BR-1");
  expect(result.restricted_cross_project_count).toBe(1);
  expect(result.items[0]?.bindings[0]).toMatchObject({ issueId: "issue-1", target: { revisionNumber: 2 }, cells: { qa: "unknown" } });
  expect(result.items[0]?.bindings[0]?.verdicts[0]).toMatchObject({
    source_mismatch: true, evidence_refs: [{ test_passed: true, unavailable: true }],
  });
  await expect(api.getTraceability("ws", "project-2", "BR-1")).rejects.toThrow("Unreadable response");
});

it("posts drafts only to the preview endpoint and requires coverage information", async () => {
  const result = {
    page_slug: "rules", from_revision: 2, to_revision: 0, outcome: "insufficient_coverage",
    semantic_changes: [], in_flight_issues: [], historical_issues: [], existing_implementations: [], verification_entries: [],
  };
  const uncertainties = { restricted_cross_project_count: 1, pagination_truncated: false, unmapped_paths: [] };
  const fetchMock = vi.fn().mockReturnValueOnce(response({ ...result, uncertainties })).mockReturnValueOnce(response(result));
  vi.stubGlobal("fetch", fetchMock);
  const api = new ApiClient("https://example.test");
  const request = { page_slug: "rules", base_revision_number: 2, draft_markdown: "## [BR-1] Rule" };
  const preview = () => api.previewWikiImpact("ws", "project-2", request, new AbortController().signal);
  await expect(preview()).resolves.toMatchObject({ uncertainties });
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toContain("/api/projects/project-2/baseline/impact-preview");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual(request);
  await expect(preview()).rejects.toThrow("Unreadable response");
});

it("submits only confirmed impact keys and rejects incomplete receipts", async () => {
  const item = { idempotency_key: "one", target_issue_id: "issue", action_kind: "create_gap_issue", identifier: "APP-8", replayed: true };
  const fetchMock = vi.fn().mockReturnValueOnce(response({ results: [item], skipped: 0 }))
    .mockReturnValueOnce(response({ results: [], skipped: 0 }))
    .mockReturnValueOnce(response({ results: [{ ...item, idempotency_key: "other" }], skipped: 0 }));
  vi.stubGlobal("fetch", fetchMock);
  const api = new ApiClient("https://example.test");
  const apply = () => api.applyWikiImpact("ws", "project", {
    basisRevisionId: "old", sourceRevisionId: "saved", actions: [{ key: "one", title: "Fix billing" }],
  });
  await expect(apply()).resolves.toMatchObject({ results: [{ issueId: "issue", replayed: true }] });
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toContain("/projects/project/baseline/impact-apply");
  expect(JSON.parse(init.body)).toEqual({
    basis_revision_id: "old", source_revision_id: "saved", actions: [{ idempotency_key: "one", title: "Fix billing" }],
  });
  await expect(apply()).rejects.toThrow("Unconfirmed response");
  await expect(apply()).rejects.toThrow("Unconfirmed response");
});
