import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setApiInstance, WikiIssueRefSchema, type ApiClient } from "@multica/core/api";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { wikiIssueRefsOptions } from "@multica/core/projects/queries";
import { createQueryClient } from "@multica/core/query-client";
import { NavigationProvider } from "../../navigation";
import { renderWithI18n } from "../../test/i18n";
import { LabrastroBatchMilestoneAction } from "./engineering-milestone-picker";
import { IssueBaselineRefsSection } from "./labrastro-issue-baseline-refs";

const { isGuest } = vi.hoisted(() => ({ isGuest: vi.fn(() => false) }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
vi.mock("@multica/core/permissions", () => ({ useIsGuest: isGuest }));

const ref = WikiIssueRefSchema.parse({
  issue_id: "task", thread_id: "thread", page_id: "page-id", page_slug: "guide",
  page_title: "Guide", section_anchor: "Release plan", section_title: "Release plan",
  quote_exact: "Release steps", anchor_kind: "text", anchor_state: "anchored",
  resolved_at: null, updated_at: "now",
});
const sharedKey = wikiIssueRefsOptions("ws", "project").queryKey;
const clauseBinding = {
  origin: "clause_binding" as const,
  id: "binding-1", issueId: "task", issueProjectId: "project", targetProjectId: "project",
  clauseId: "clause-1", clauseKey: "BR-1", title: "Release rule",
  pageSlug: "rules", pageTitle: "Rules", sectionAnchor: "BR-1", relationKind: "changes" as const,
  basisVersionId: "version-1", targetVersionId: "version-2",
  basis: { id: "version-1", revisionNumber: 1, versionState: "superseded" as const },
  target: { id: "version-2", revisionNumber: 2, versionState: "approved_pending" as const },
  latestEffective: { id: "version-3", revisionNumber: 3, versionState: "effective" as const },
  basisSuperseded: true,
};
const config = vi.fn(), refs = vi.fn(), setMilestones = vi.fn();
const bindings = vi.fn(), projects = vi.fn(), clauses = vi.fn();
const createBinding = vi.fn(), updateBinding = vi.fn(), deleteBinding = vi.fn();
let client: ReturnType<typeof createQueryClient>;

beforeEach(() => {
  client = createQueryClient();
  isGuest.mockReset().mockReturnValue(false);
  config.mockReset().mockResolvedValue({
    engineering: { enabled: true, currentStage: 1, stages: [{ stage: 1, title: "Foundation", goal: "" }] },
    issueMilestones: {},
  });
  refs.mockReset().mockResolvedValue({ items: [] });
  bindings.mockReset().mockResolvedValue({ items: [], restrictedCount: 0 });
  projects.mockReset().mockResolvedValue({ projects: [] });
  clauses.mockReset().mockResolvedValue([]);
  createBinding.mockReset().mockResolvedValue(undefined);
  updateBinding.mockReset().mockResolvedValue(undefined);
  deleteBinding.mockReset().mockResolvedValue(undefined);
  setMilestones.mockReset().mockResolvedValue({ issueIds: ["task"], milestone: 1, updated: 1 });
  setApiInstance({
    getProjectEngineeringConfig: config,
    getProjectWikiIssueRefs: refs,
    getIssueClauseBindings: bindings,
    listProjects: projects,
    listWikiClauses: clauses,
    createIssueClauseBinding: createBinding,
    updateIssueClauseBinding: updateBinding,
    deleteIssueClauseBinding: deleteBinding,
    setProjectIssueMilestones: setMilestones,
  } as unknown as ApiClient);
});

afterEach(() => { cleanup(); client.clear(); });

function renderRefs(projectId: string | null, variant?: "page" | "peek") {
  renderWithI18n(<QueryClientProvider client={client}>
    <WorkspaceSlugProvider slug="dev">
      <NavigationProvider value={{ push: vi.fn(), replace: vi.fn(), back: vi.fn(),
        pathname: "/", searchParams: new URLSearchParams(), hash: "", getShareableUrl: (path) => path }}>
        <IssueBaselineRefsSection projectId={projectId} issueId="task" variant={variant} />
      </NavigationProvider>
    </WorkspaceSlugProvider>
  </QueryClientProvider>);
}

it.each([null, "project"])("skips engineering section when engineering is unavailable for project %s", async (projectId) => {
  config.mockResolvedValue({ engineering: { enabled: false }, issueMilestones: {} });
  client.setQueryData(sharedKey, { items: [ref] });
  renderRefs(projectId);
  if (projectId) await waitFor(() => expect(config).toHaveBeenCalledWith("ws", projectId));
  else expect(config).not.toHaveBeenCalled();
  expect(refs).not.toHaveBeenCalled();
  expect(bindings).not.toHaveBeenCalled();
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
  expect(document.querySelector("[data-issue-engineering-section]")).toBeNull();
});

it("skips requests and hides the section for guest users", () => {
  isGuest.mockReturnValue(true);
  renderRefs("project");
  expect(config).not.toHaveBeenCalled();
  expect(refs).not.toHaveBeenCalled();
  expect(bindings).not.toHaveBeenCalled();
  expect(document.querySelector("[data-issue-engineering-section]")).toBeNull();
});

it("binds a selection in one request and clears it after success", async () => {
  const saved = vi.fn();
  renderWithI18n(<QueryClientProvider client={client}>
    <LabrastroBatchMilestoneAction projectId="project" issueIds={["a", "b"]} triggerRender={<button />} onSaved={saved} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "Milestone" }));
  fireEvent.click(await screen.findByRole("button", { name: "M1 · Foundation" }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(setMilestones).toHaveBeenCalledExactlyOnceWith("ws", "project", { issueIds: ["a", "b"], milestone: 1 });
});

it("renders the milestone picker even without baseline refs and updates or clears the milestone", async () => {
  const bound: Record<string, number> = {};
  config.mockImplementation(async () => ({
    engineering: { enabled: true, currentStage: 1, stages: [{ stage: 1, title: "Foundation", goal: "" }] },
    issueMilestones: { ...bound },
  }));
  setMilestones.mockImplementation(async (_ws: string, _project: string, data: { issueIds: string[]; milestone: number | null }) => {
    for (const id of data.issueIds) {
      if (data.milestone === null) delete bound[id];
      else bound[id] = data.milestone;
    }
    return { issueIds: data.issueIds, milestone: data.milestone, updated: data.issueIds.length };
  });

  renderRefs("project");
  const trigger = await screen.findByRole("button", { name: "No milestone" });
  fireEvent.click(trigger);

  fireEvent.click(await screen.findByRole("button", { name: "M1 · Foundation" }));
  await waitFor(() => expect(setMilestones).toHaveBeenCalledWith("ws", "project", { issueIds: ["task"], milestone: 1 }));
  expect(await screen.findByRole("button", { name: "M1 · Foundation" })).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "M1 · Foundation" }));
  fireEvent.click(await screen.findByRole("button", { name: "No milestone" }));
  await waitFor(() => expect(setMilestones).toHaveBeenLastCalledWith("ws", "project", { issueIds: ["task"], milestone: null }));
  expect(await screen.findByRole("button", { name: "No milestone" })).toBeInTheDocument();
});

it("renders the peek pill milestone picker alongside baseline refs", async () => {
  config.mockResolvedValue({
    engineering: { enabled: true, currentStage: 2, stages: [{ stage: 1, title: "Foundation", goal: "" }] },
    issueMilestones: { task: 1 },
  });
  client.setQueryData(sharedKey, { items: [ref] });
  renderRefs("project", "peek");
  expect(await screen.findByRole("button", { name: "M1 · Foundation" })).toBeInTheDocument();
  expect(await screen.findByRole("link", { name: /Release steps/ })).toBeInTheDocument();
});

it("drops an unlinked reference when the mounted sidebar's shared cache is invalidated", async () => {
  client.setQueryData(sharedKey, { items: [ref] });
  renderRefs("project");
  const link = await screen.findByRole("link", { name: /Release steps/ });
  expect(link).toHaveAttribute("href", "/dev/projects/project?tab=wiki&page=guide&section=Release+plan&thread=thread");
  expect(refs).not.toHaveBeenCalled();

  await act(() => client.invalidateQueries({ queryKey: sharedKey }));
  await waitFor(() => expect(refs.mock.calls).toEqual([["ws", "project", "task"]]));
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
});

it("fetches the new binding when opened with an already invalidated empty project snapshot", async () => {
  client.setQueryData(sharedKey, { items: [] });
  await client.invalidateQueries({ queryKey: sharedKey });
  refs.mockResolvedValue({ items: [ref] });
  renderRefs("project");

  expect(await screen.findByRole("link", { name: /Release steps/ })).toBeVisible();
  expect(refs.mock.calls).toEqual([["ws", "project", "task"]]);
});

it("renders multiple relation and version chips with a restricted-count row", async () => {
  bindings.mockResolvedValue({
    items: [clauseBinding, {
      ...clauseBinding, id: "binding-2", clauseId: "clause-2", clauseKey: "BR-2", title: "Verification rule",
      relationKind: "follows" as const, basisVersionId: "version-3", targetVersionId: "version-3",
      basis: { id: "version-3", revisionNumber: 3, versionState: "effective" as const },
      target: { id: "version-3", revisionNumber: 3, versionState: "effective" as const },
      basisSuperseded: false,
    }],
    restrictedCount: 2,
  });
  renderRefs("project");

  expect(await screen.findByRole("link", { name: "Rules § Release rule" })).toHaveAttribute("href", "/dev/projects/project?tab=wiki&page=rules&section=BR-1");
  expect(screen.getByText("Changes")).toBeInTheDocument();
  expect(screen.getByText("Follows")).toBeInTheDocument();
  expect(screen.getByText("Target v2 pending")).toBeInTheDocument();
  expect(screen.getAllByText("Basis superseded", { exact: false }).length).toBeGreaterThan(0);
  expect(screen.getByText("Restricted cross-project clauses: 2")).toBeInTheDocument();
});

it("creates a cross-project changes binding with basis and target versions", async () => {
  projects.mockResolvedValue({ projects: [{ id: "project", title: "Current" }, { id: "target", title: "Target" }] });
  clauses.mockResolvedValue([{
    id: "clause-1", clause_key: "BR-1", title: "Refund window",
    effective: { id: "version-1", revision_number: 1, version_state: "effective" },
    approved_pending: { id: "version-2", revision_number: 2, version_state: "approved_pending" },
    versions: [
      { id: "version-1", revision_number: 1, version_state: "effective" },
      { id: "version-2", revision_number: 2, version_state: "approved_pending" },
    ],
  }]);
  renderRefs("project");

  fireEvent.click(await screen.findByRole("button", { name: "Bind clause" }));
  await screen.findByRole("option", { name: "Target" });
  fireEvent.change(screen.getByLabelText("Target project"), { target: { value: "target" } });
  await waitFor(() => expect(clauses).toHaveBeenCalledWith("ws", "target", ""));
  fireEvent.click(await screen.findByText("Refund window"));
  fireEvent.click(screen.getByRole("button", { name: "Changes" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

  await waitFor(() => expect(createBinding).toHaveBeenCalledExactlyOnceWith("ws", "task", {
    projectId: "target", clauseId: "clause-1", relationKind: "changes",
    basisVersionId: "version-1", targetVersionId: "version-2",
  }));
  expect(clauses).toHaveBeenCalledWith("ws", "target", "");
});

it("edits versions and unbinds through the existing binding routes", async () => {
  bindings.mockResolvedValue({ items: [clauseBinding], restrictedCount: 0 });
  renderRefs("project");

  fireEvent.click(await screen.findByRole("button", { name: "Edit clause binding: BR-1" }));
  fireEvent.change(screen.getByLabelText("Target"), { target: { value: "version-3" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(updateBinding).toHaveBeenCalledExactlyOnceWith("ws", "task", "binding-1", {
    projectId: "project", clauseId: "clause-1", relationKind: "changes",
    basisVersionId: "version-1", targetVersionId: "version-3",
  }));

  fireEvent.click(screen.getByRole("button", { name: "Unbind BR-1" }));
  await waitFor(() => expect(deleteBinding).toHaveBeenCalledExactlyOnceWith("ws", "task", "binding-1"));
});

it("offers retry after a binding read failure", async () => {
  client.setDefaultOptions({ queries: { retry: false } });
  bindings.mockRejectedValueOnce(new Error("offline"));
  renderRefs("project");
  expect(await screen.findByText("Couldn't load clause bindings. Try again.")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("No clauses bound yet.", { exact: false })).toBeInTheDocument();
  expect(bindings).toHaveBeenCalledTimes(2);
});

it("renders multiple source-issue revision refs with distinct keys and clean wiki page hrefs", async () => {
  const revA = WikiIssueRefSchema.parse({
    issue_id: "task", thread_id: "", page_id: "page-a", page_slug: "overview",
    page_title: "Overview", section_anchor: "", section_title: "",
    quote_exact: "Updated architecture", anchor_kind: "section", anchor_state: "anchored",
    resolved_at: null, updated_at: "2026-11-02T00:00:00Z",
  });
  const revB = WikiIssueRefSchema.parse({
    issue_id: "task", thread_id: "", page_id: "page-b", page_slug: "rules",
    page_title: "Rules", section_anchor: "", section_title: "",
    quote_exact: "", anchor_kind: "section", anchor_state: "anchored",
    resolved_at: null, updated_at: "2026-11-01T00:00:00Z",
  });
  client.setQueryData(sharedKey, { items: [revA, revB, ref] });
  renderRefs("project");

  expect(await screen.findByRole("link", { name: /Overview/ })).toHaveAttribute(
    "href",
    "/dev/projects/project?tab=wiki&page=overview",
  );
  expect(screen.getByRole("link", { name: /Rules/ })).toHaveAttribute(
    "href",
    "/dev/projects/project?tab=wiki&page=rules",
  );
  expect(screen.getByRole("link", { name: /Release steps/ })).toHaveAttribute(
    "href",
    "/dev/projects/project?tab=wiki&page=guide&section=Release+plan&thread=thread",
  );
});
