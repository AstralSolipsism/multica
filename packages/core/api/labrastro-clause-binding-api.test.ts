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
