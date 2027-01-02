import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, IssueClauseBindingSchema, setApiInstance, WikiIssueRefSchema, type ApiClient, type WikiClause } from "@multica/core/api";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { projectKeys, wikiIssueRefsOptions } from "@multica/core/projects/queries";
import { createQueryClient } from "@multica/core/query-client";
import type { TimelineEntry } from "@multica/core/types";
import { DropdownMenu, DropdownMenuContent } from "@multica/ui/components/ui/dropdown-menu";
import { EngineeringViewsProvider } from "../../layout/dashboard-layout";
import { NavigationProvider } from "../../navigation";
import { renderWithI18n } from "../../test/i18n";
import { LabrastroBatchMilestoneAction } from "./engineering-milestone-picker";
import { currentHandoff, IssueBaselineRefsSection } from "./labrastro-issue-baseline-refs";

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
const clauseBindingWire = {
  origin: "clause_binding",
  id: "binding-1", issue_id: "task", issue_project_id: "project", target_project_id: "project",
  clause_id: "clause-1", clause_key: "BR-1", title: "Release rule",
  page_slug: "rules", page_title: "Rules", section_anchor: "BR-1", relation_kind: "changes",
  basis_clause_version_id: "version-1", target_clause_version_id: "version-2",
  basis: { id: "version-1", revision_number: 1, version_state: "superseded" },
  target: { id: "version-2", revision_number: 2, version_state: "approved_pending" },
  latest_effective: { id: "version-3", revision_number: 3, version_state: "effective" },
  basis_superseded: true,
};
const clauseBinding = IssueClauseBindingSchema.parse(clauseBindingWire);
const config = vi.fn(), refs = vi.fn(), setMilestones = vi.fn();
const bindings = vi.fn(), projects = vi.fn(), clauses = vi.fn(), receipts = vi.fn();
const boundaryCheck = vi.fn();
const verdicts = vi.fn(), history = vi.fn();
const previewWikiImpact = vi.fn();
const preview = vi.fn(), trace = vi.fn();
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
  boundaryCheck.mockReset().mockResolvedValue(null);
  verdicts.mockReset().mockResolvedValue({ patches: [], items: [], restricted_cross_project_count: 0 });
  bindings.mockReset().mockResolvedValue({ items: [], restrictedCount: 0 });
  receipts.mockReset().mockResolvedValue([]);
  projects.mockReset().mockResolvedValue({ projects: [] });
  clauses.mockReset().mockResolvedValue([]);
  createBinding.mockReset().mockResolvedValue(undefined);
  updateBinding.mockReset().mockResolvedValue(undefined);
  deleteBinding.mockReset().mockResolvedValue(undefined);
  setMilestones.mockReset().mockResolvedValue({ issueIds: ["task"], milestone: 1, updated: 1 });
  setApiInstance({
    previewWikiImpact,
    checkIssueRelease: preview.mockReset(),
    getTraceability: trace.mockReset(),
    listIssueWorkflows: async () => ({ workflows: [{ id: "flow", is_default: true, steps: [{ status_key: "done" }] }] }),
    listIssueStatuses: async () => ({ statuses: [] }),
    listWorkspaces: async () => [],
    getProjectEngineeringConfig: config,
    getProjectWikiIssueRefs: refs,
    getIssueClauseBindings: bindings,
    getIssueContractReceipts: receipts,
    getIssueBoundaryCheck: boundaryCheck,
    getIssueReviewVerdicts: verdicts,
    getIssueReleaseHistory: history.mockReset().mockResolvedValue([]),
    listProjects: projects,
    listWikiClauses: clauses,
    createIssueClauseBinding: createBinding,
    updateIssueClauseBinding: updateBinding,
    deleteIssueClauseBinding: deleteBinding,
    setProjectIssueMilestones: setMilestones,
  } as unknown as ApiClient);
});

afterEach(() => { cleanup(); client.clear(); });

function renderRefs(projectId: string | null, variant?: "page" | "peek", closed: boolean | "cancelled" = false,
  activity?: { timeline?: TimelineEntry[]; question?: TimelineEntry; onQuestion: (id: string) => void }) {
  const status = closed === true ? "done" : closed || "qa";
  return renderWithI18n(<QueryClientProvider client={client}>
    <EngineeringViewsProvider>
      <WorkspaceSlugProvider slug="dev">
        <NavigationProvider value={{ push: vi.fn(), replace: vi.fn(), back: vi.fn(),
          pathname: "/", searchParams: new URLSearchParams(), hash: "", getShareableUrl: (path) => path }}>
          <IssueBaselineRefsSection variant={variant}
            issue={{ project_id: projectId, id: "task", status, assignee_type: "agent", assignee_id: "inspector" }}
            category={closed === "cancelled" ? "closed" : closed ? "done" : "started"}
            resolveStatusLabel={key => key.toUpperCase()} getActorName={(_, id) => id} {...activity} />
        </NavigationProvider>
      </WorkspaceSlugProvider>
    </EngineeringViewsProvider>
  </QueryClientProvider>);
}

async function openDetails() {
  fireEvent.click(await screen.findByRole("button", { name: "Delivery details" }));
  return screen.findByRole("dialog", { name: "Delivery details" });
}

async function openVersions() {
  for (const row of await screen.findAllByText("Versions and binding")) fireEvent.click(row);
}

const approval = {
  latest: true, validity: "valid", affected_components: [], incremental_recheck_paths: [],
  id: "review", pull_request_id: "pr", stage_kind: "primary_review", verdict: "approved",
  head_sha: "cafebabe", base_sha: "11223344", created_at: "2026-10-01T12:00:00Z",
  clause_versions: [{ clause_key: "BR-4", revision_number: 2 }], affected_clauses: [],
  evidence_refs: [{ kind: "comment", id: "abc123", revision: 2 }],
};

it.each([
  ["stale_patch", "old-head", "Patch changed"],
  ["valid", approval.head_sha, "Historical only"],
])("shows only the newest review per PR when the primary review is %s", async (validity, head_sha, previous) => {
  verdicts.mockResolvedValue({
    patches: [{ pull_request_id: "pr", number: 42 }, { pull_request_id: "other", number: 43 }],
    items: [
      { ...approval, id: "second", stage_kind: "re_review" },
      { ...approval, verdict: "changes_requested", validity, head_sha },
      { ...approval, id: "another", pull_request_id: "other" },
    ],
  });
  renderRefs("project", "peek");
  expect(await screen.findByText("#42 · Re-review · Approved")).toBeVisible();
  expect(screen.getByText("#43 · Review · Approved")).toBeVisible();
  const card = within(await openDetails());
  expect(card.queryByText("Changes requested")).toBeNull();
  fireEvent.click(card.getByText("Past decisions · 1"));
  expect(card.getByText("Changes requested").closest("li")).toHaveTextContent(previous);
  expect(card.getByText("Re-review").closest("li")).toHaveTextContent("Current");
});

it.each([
  [{ qa_record: { recheck_of: "request-id" } }, "Scoped QA", "Approved", "Scoped QA request-id"],
  [{ qa_record: { request_recheck: true } }, "Scoped QA", "Blocked", "Scoped QA review"],
  [{ qa_recheck_restricted: true }, "Scoped QA", "Approved", "Scoped QA"],
  [{ qa_record: {} }, "QA", "Approved", null],
] as const)("keeps the QA scope in both views for %j", async (record, stage, outcome, scope) => {
  verdicts.mockResolvedValue({
    patches: [{ pull_request_id: "pr", number: 42 }],
    items: [{ ...approval, stage_kind: "qa", verdict: outcome.toLowerCase(), reviewed_paths: ["src/order.ts"], ...record }],
  });
  renderRefs("project", "page");
  expect(await screen.findByText(`#42 · ${stage} · ${outcome}`)).toBeVisible();
  const card = within(await openDetails());
  expect(card.getByText(stage).closest("li")).toHaveTextContent(outcome);
  expect(card.queryByText("src/order.ts")).toBeNull();
  fireEvent.click(card.getByRole("button", { name: "View evidence" }));
  if (scope) {
    expect(card.getByText("src/order.ts")).toBeVisible();
    expect(card.getByText(scope, { selector: "p" })).toBeVisible();
  }
  expect(preview).not.toHaveBeenCalled();
});

it("shows the old approval alongside the current patch warning and evidence", async () => {
  verdicts.mockResolvedValue({
    patches: [{ pull_request_id: "pr", number: 42 }], restricted_cross_project_count: 0,
    items: [{
      ...approval, validity: "stale_patch",
      evidence_refs: [...approval.evidence_refs, { kind: "comment", id: "old", test_passed: true, unavailable: true }],
      affected_components: ["app.api"], incremental_recheck_paths: ["server/main.go"], scope_incomplete: true,
    }],
  });
  renderRefs("project", "peek");
  await openDetails();
  const card = within(await screen.findByRole("region", { name: "Review and QA" }));
  expect(card.queryByText("server/main.go")).toBeNull();
  fireEvent.click(card.getByRole("button", { name: "View evidence" }));
  expect(card.getByText("Approved")).toBeVisible();
  expect(card.getByText("Patch changed")).toBeVisible();
  expect(card.getByText("BR-4 v2")).toBeVisible();
  expect(card.getByText("server/main.go")).toBeVisible();
  expect(card.getByText("Partial list. Check the full diff.")).toBeVisible();
  expect(card.getByRole("link", { name: "Comment abc123 · v2" }).getAttribute("href")).toContain("#comment-abc123");
  expect(card.getByText("Reviewer confirmation · Comment old · Evidence changed or unavailable")).toBeVisible();
  expect(card.getAllByRole("link")).toHaveLength(1);
  fireEvent.click(card.getByRole("link"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it.each([
  { projectId: null, closed: false },
  { projectId: "project", closed: true },
  { projectId: "disabled", closed: false },
])("keeps historical evidence for $projectId with closed=$closed", async ({ projectId, closed }) => {
  if (projectId === "disabled") config.mockResolvedValue({ engineering: { enabled: false }, issueMilestones: {} });
  verdicts.mockResolvedValue({
    patches: [], restricted_cross_project_count: 0,
    items: [{ ...approval, latest: false, historical: true, validity: "missing" }],
  });
  renderRefs(projectId, "page", closed);
  await openDetails();
  const card = within(await screen.findByRole("region", { name: "Review and QA" }));
  expect(screen.queryByRole("region", { name: "Preview delivery conditions" })).toBeNull();
  fireEvent.click(card.getByText("Past decisions · 1"));
  fireEvent.click(card.getByRole("button", { name: "View evidence" }));
  expect(card.getByText("Approved")).toBeVisible();
  expect(card.getByText("Historical only")).toBeVisible();
  expect(card.getByRole("link", { name: "Comment abc123 · v2" })).toBeVisible();
  expect(card.queryByText("Current")).toBeNull();
});

const report = {
  status: "passed", pull_request_id: "pr1", pr_number: 1, head_sha: "head", base_sha: "base", findings: [],
  c4_page_slug: "design", c4_revision_number: 3, allowed_count: 0, forbidden_count: 0, unknown_count: 0, uncovered_count: 0,
};

const comparison = { pull_request_id: "pr", number: 42, head_sha: approval.head_sha, base_sha: approval.base_sha };
const merged = { ...comparison, state: "merged" };
const finalReviews = ["qa", "re_review"].map(stage_kind => ({
  ...approval, id: stage_kind, stage_kind, latest: false, historical: true, validity: "missing", contract_snapshot_sha256: "",
}));
const snapshot = {
  ...comparison, check_id: "original", boundary_status: "passed_with_unknowns", contract_snapshot_sha256: "",
  test_evidence: finalReviews.map(v => ({ ...v.evidence_refs[0], actor_type: "agent", actor_id: v.id,
    source: "review_attested", accepted: true, stage_kind: v.stage_kind, verdict_id: v.id })),
};
const merge = { ...merged, operation: "managed_merge", allowed: true, patches: [snapshot], missing_items: [], release_gate_mode: "observe" };

const activity: TimelineEntry = { type: "activity", action: "status_changed", id: "change", created_at: "now", actor_type: "member", actor_id: "member",
  details: { to: "qa", handoff_to_type: "agent", handoff_to_id: "inspector" } };

it("only identifies a recipient for a matching workflow handoff that still applies", () => {
  const issue = { status: "qa", assignee_type: "agent", assignee_id: "inspector" } as const;
  expect(currentHandoff(issue, [])).toBeUndefined();
  expect(currentHandoff(issue, [activity])).toEqual({ type: "agent", id: "inspector" });
  expect(currentHandoff({ ...issue, status: "reopened" }, [activity])).toBeUndefined();
  expect(currentHandoff({ ...issue, assignee_id: "archivist" }, [activity])).toBeUndefined();
  expect(currentHandoff(issue, [activity, { ...activity, action: "assignee_changed" }])).toBeUndefined();
});

it("only shows the handoff and question when the host has a current timeline", async () => {
  const question: TimelineEntry = { type: "comment", id: "ask", actor_type: "agent", actor_id: "inspector", created_at: "now",
    question: { questions: [{ id: "choice", type: "single", title: "Which target?", options: [], allow_other: true }] } };
  const onQuestion = vi.fn();
  renderRefs("project", "peek", false, { question, onQuestion });
  await screen.findByRole("button", { name: "Delivery details" });
  expect(screen.queryByText("QA · Handed to inspector")).toBeNull();
  expect(screen.queryByText("Decision pending · Which target?")).toBeNull();
  cleanup();
  renderRefs("project", "page", false, { timeline: [activity, question], question, onQuestion });
  expect(await screen.findByText("QA · Handed to inspector")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Decision pending · Which target?" }));
  expect(onQuestion).toHaveBeenCalledExactlyOnceWith("ask");
  expect(within(await openDetails()).getByText("QA · Handed to inspector")).toBeVisible();
  expect(preview).not.toHaveBeenCalled();
});

it("shows a missing review once across both operations while preserving QA accepted at merge", async () => {
  const missing = { code: "review_missing", detail: "PR #42 · review decision is missing." };
  verdicts.mockResolvedValue({ patches: [merged], items: [finalReviews[0]] });
  history.mockResolvedValue([{ ...merge, operation: "done", patches: [{ ...snapshot, test_evidence: [] }],
    missing_items: [missing, { code: "tests_missing", detail: "Test reference unavailable" }] },
    { ...merge, missing_items: [missing] }]);
  renderRefs("project", "page", true);
  expect(await screen.findByText("QA · Approved")).toBeVisible();
  expect(screen.getByText("At merge / At completion · #42 · Review · Missing")).toBeVisible();
  expect(screen.getByText("At completion · #42 · Passing test evidence · Missing")).toBeVisible();
  expect(screen.queryByText("Review · Approved")).toBeNull();
});

it.each(["page", "peek"] as const)("recovers a visible release with no verdicts in %s", async variant => {
  const missing = ["review_missing", "qa_missing", "tests_missing"].map(code => ({ code, detail: code }));
  const audit = { ...merge, patches: [{ ...comparison, test_evidence: [] }], missing_items: missing };
  history.mockResolvedValue([{ ...audit, operation: "done" }, audit]);
  renderRefs("project", variant, true);
  expect(await screen.findByText("PR #42")).toBeVisible();
  expect(screen.getByText(merged.head_sha)).toBeVisible();
  expect(screen.getByText("At merge · Observe · Allowed")).toBeVisible();
  const dialog = within(await openDetails());
  for (const stage of ["Review", "QA", "Passing test evidence"]) {
    const gap = `At merge / At completion · #42 · ${stage} · Missing`;
    expect(screen.getAllByText(gap)).toHaveLength(2);
    expect(dialog.getByText(gap)).toBeVisible();
  }
  expect(dialog.queryByText("Approved")).toBeNull();
  expect(dialog.getByText("At merge · Release evidence")).toBeVisible();
  fireEvent.click(dialog.getByText("At completion · Release evidence"));
  expect(dialog.getByText(`#42 · ${merged.base_sha} → ${merged.head_sha}`)).toBeVisible();
  expect(history).toHaveBeenCalledExactlyOnceWith("ws", "task");
  expect(preview).not.toHaveBeenCalled();
});

it("keeps the completion version separate from a previous merge and ignores preflights without verdicts", async () => {
  const old = { ...comparison, head_sha: "old-head" };
  history.mockResolvedValue([{ ...merge, operation: "done" }, { ...merge, operation: "gh_preflight" },
    { ...merge, ...old, patches: [old] }]);
  renderRefs("project", "peek", true);
  expect(await screen.findByText("At completion · Observe · Allowed")).toBeVisible();
  expect(screen.getByText(comparison.head_sha)).toBeVisible();
  expect(screen.queryByText("At merge · Observe · Allowed")).toBeNull();
  expect(screen.queryByText("Merged")).toBeNull();
  expect(screen.queryByText("QA · Approved")).toBeNull();
});

it("keeps a cancelled delivery historical and uses live decisions after reopening", async () => {
  verdicts.mockResolvedValue({ patches: [merged], items: finalReviews });
  history.mockResolvedValue([merge]);
  renderRefs("project", "page", "cancelled");
  expect(await screen.findByText("Cancelled")).toBeVisible();
  expect(await screen.findByText("Past decisions · 2")).toBeVisible();
  expect(screen.queryByText("QA · Approved")).toBeNull();
  cleanup();
  verdicts.mockResolvedValue({ patches: [merged], items: [{ ...approval, verdict: "blocked" }, ...finalReviews] });
  renderRefs("project", "peek");
  expect(await screen.findByText("#42 · Review · Blocked")).toBeVisible();
  expect(history).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
});

it("attributes an approval first accepted at completion to that action only", async () => {
  verdicts.mockResolvedValue({ patches: [merged], items: finalReviews });
  history.mockResolvedValue([{ ...merge, operation: "done" }, { ...merge, patches: [{ ...snapshot, test_evidence: [] }] }]);
  renderRefs("project", "peek", true);
  const action = await screen.findByText("At completion · Observe · Allowed");
  expect(action.parentElement).toHaveTextContent("QA · Approved");
  expect(screen.getByText("At merge · Observe · Allowed").parentElement).not.toHaveTextContent("Approved");
});

it("keeps merge and completion evidence separate and never borrows a verdict from another PR or contract", async () => {
  const other = { ...merged, pull_request_id: "another", number: 43 };
  verdicts.mockResolvedValue({ patches: [merged, other], items: [finalReviews[0], { ...finalReviews[1], contract_snapshot_sha256: "old" }] });
  history.mockResolvedValue([{ ...merge, operation: "done", pull_request_id: null, head_sha: "", base_sha: "",
    patches: [{ ...snapshot, test_evidence: [] }, { ...snapshot, ...other }], missing_items: [{ code: "tests_missing", detail: "Tests missing" }] }, merge]);
  renderRefs("project", "peek", true);
  expect(await screen.findByText("QA · Approved")).toBeVisible();
  expect(screen.queryByText("Re-review · Approved")).toBeNull();
  expect(screen.getByText("At completion · Tests missing")).toBeVisible();
  const dialog = within(await openDetails());
  expect(dialog.getAllByText("Test confirmation accepted")).toHaveLength(1);
  expect(dialog.getByText("At merge · Release evidence")).toBeVisible();
  expect(dialog.getByText("At completion · Release evidence")).toBeVisible();
});

it.each(["page", "peek"] as const)("shows accepted evidence for the merged patch in %s and folds the earlier rejection", async variant => {
  const old = { ...finalReviews[1], stage_kind: "primary_review", id: "first", head_sha: "older", verdict: "changes_requested" };
  verdicts.mockResolvedValue({ patches: [merged], items: [...finalReviews, old] });
  history.mockResolvedValue([{ ...merge, operation: "check_merge", patches: [] },
    { ...merge, missing_items: [{ code: "boundary_uncertain", detail: "Incomplete report" }] }]);
  boundaryCheck.mockResolvedValue({ ...report, ...merged, id: "original", pr_number: 42, stale_model: true,
    status: "passed_with_unknowns", uncovered_count: 4, findings: ["guide", "ref/a", "ref/b", "ref/c"].map(name =>
      ({ kind: "uncovered", rule: "missing_path", file: "docs/help/" + name })) });
  renderRefs("project", variant, true);
  expect(await screen.findByText("Re-review · Approved")).toBeVisible();
  expect(screen.getByText("QA · Approved")).toBeVisible();
  expect(screen.getByText("At merge · Observe · Allowed")).toBeVisible();
  expect(screen.getByText("Files without a component mapping · 4")).toBeVisible();
  expect(screen.queryByText("At merge · #42 · Architecture check · Incomplete coverage")).toBeNull();
  const dialog = within(await openDetails());
  expect(dialog.getAllByText("Test confirmation accepted")).toHaveLength(2);
  expect(dialog.queryByText("Changes requested")).toBeNull();
  expect(dialog.queryByText("Unknown")).toBeNull();
  expect(dialog.queryByText("docs/help/guide")).toBeNull();
  fireEvent.click(dialog.getByText("docs/help/"));
  expect(dialog.getByText("docs/help/guide")).toBeVisible();
  fireEvent.click(dialog.getByText("Past decisions · 1"));
  expect(dialog.getByText("Changes requested").closest("li")).toHaveTextContent("Patch changed");
  expect(history).toHaveBeenCalledExactlyOnceWith("ws", "task");
  expect(preview).not.toHaveBeenCalled();
});

it.each([
  ["boundary_uncertain", "Incomplete coverage"],
  ["boundary_violated", "Violation"],
])("retains %s from old receipts with no report id or status", async (code, label) => {
  verdicts.mockResolvedValue({ patches: [merged], items: finalReviews });
  const audit = { ...merge, patches: [{ ...snapshot, check_id: undefined, boundary_status: undefined }],
    missing_items: [{ code, detail: "Original report detail" }] };
  history.mockResolvedValue([{ ...audit, operation: "done" }, audit]);
  renderRefs("project", "peek", true);
  const warning = `At merge / At completion · #42 · Architecture check · ${label}`;
  expect(await screen.findByText(warning)).toBeVisible();
  const dialog = within(await openDetails());
  expect(dialog.getByText(warning)).toBeVisible();
  fireEvent.click(dialog.getByText("At merge · Release evidence"));
  fireEvent.click(dialog.getByText("At completion · Release evidence"));
  expect(dialog.getAllByText("Original report detail")).toHaveLength(2);
});

it.each([{ ...merge, allowed: false }, { ...merge, patches: [{ ...snapshot, contract_snapshot_sha256: undefined }] }])(
  "does not promote approvals without permission and contract evidence (allowed=$allowed)", async audit => {
    verdicts.mockResolvedValue({ patches: [merged], items: finalReviews });
    history.mockResolvedValue([audit]);
    renderRefs("project", "peek", true);
    expect(await screen.findByText("No confirmed review or QA evidence for this action.")).toBeVisible();
    expect(within(await openDetails()).queryByText("Approved")).toBeNull();
  },
);

it.each([
  { ...merge, operation: "gh_preflight" }, { ...merge, operation: "external_merge_unverified" },
  { ...merge, operation: "managed_merge_observed" },
  { ...merge, operation: "check_done" }, { ...merge, head_sha: "old" }, { ...merge, base_sha: "old" },
  { ...merge, patches: [{ ...snapshot, pull_request_id: "another" }] }, { ...merge, patches: [] },
])("does not promote a check or a different comparison to a delivery ($operation, $base_sha, $head_sha)", async audit => {
  verdicts.mockResolvedValue({ patches: [merged], items: finalReviews });
  history.mockResolvedValue([audit]);
  renderRefs("project", "page", true);
  expect(await screen.findByText("No matching release record for this version.")).toBeVisible();
  expect(screen.queryByText("QA · Approved")).toBeNull();
});

it("separates missing or rejected decisions from approvals even when the policy allowed completion", async () => {
  verdicts.mockResolvedValue({ patches: [merged], items: [finalReviews[0], { ...finalReviews[1], verdict: "changes_requested" }] });
  history.mockResolvedValue([{ ...merge, operation: "done", patches: [{ ...snapshot,
    test_evidence: [{ ...snapshot.test_evidence[0], accepted: false }, snapshot.test_evidence[1]] }],
    missing_items: [{ code: "review_changes_requested", detail: "Review requested changes" }] }]);
  renderRefs("project", "peek", true);
  expect(await screen.findByText("At completion · Observe · Allowed")).toBeVisible();
  expect(screen.getByText("At completion · Review requested changes")).toBeVisible();
  expect(screen.queryByText("QA · Approved")).toBeNull();
  expect(within(await openDetails()).queryByText("Test confirmation accepted")).toBeNull();
});

it("keeps the original result when a later report for the same patch finds a violation", async () => {
  verdicts.mockResolvedValue({ patches: [merged], items: finalReviews });
  history.mockResolvedValue([merge]);
  boundaryCheck.mockResolvedValue({ ...report, ...merged, id: "new", pr_number: 42, status: "violated", forbidden_count: 1 });
  renderRefs("project", "page", true);
  const dialog = within(await openDetails());
  expect(await dialog.findByText("No violations found in the checked scope. Coverage is incomplete.")).toBeVisible();
  expect(dialog.getByText("Violation").parentElement).toHaveTextContent("Latest report");
});

it("drops accepted results during an access check and leaves history folded on denial", async () => {
  verdicts.mockResolvedValue({ patches: [merged], items: finalReviews });
  const refresh = Promise.withResolvers<never>();
  history.mockResolvedValueOnce([merge]).mockImplementationOnce(() => refresh.promise);
  renderRefs("project", "page", true);
  expect(await screen.findByText("QA · Approved")).toBeVisible();
  act(() => { void client.invalidateQueries({ queryKey: projectKeys.all("ws") }); });
  await waitFor(() => expect(screen.queryByText("QA · Approved")).toBeNull());
  refresh.reject(new ApiError("denied", 403, "Forbidden"));
  expect(await screen.findByText("No access to release history.")).toBeVisible();
  expect(screen.queryByText("QA · Approved")).toBeNull();
});

it.each(["page", "peek"] as const)("keeps %s passive until the user previews an applicable target", async variant => {
  projects.mockResolvedValue({ projects: [{ id: "project", workflow_id: "flow" }] });
  const outside = { ...report, status: "not_applicable", pr_number: 80 };
  boundaryCheck.mockResolvedValue({ ...outside, additional_reports: [{
    ...report, status: "violated", pull_request_id: "pr2", pr_number: 543, forbidden_count: 1,
    uncovered_count: 2, findings: [{ kind: "forbidden", rule: "missing_directed_relation", file: "secret.ts" }],
  }] });
  preview.mockResolvedValue({
    release_gate_mode: "enforce", allowed: false, patches: [],
    missing_items: [{ code: "boundary_violated", detail: "PR #543", recovery_action: "Check dependencies" }],
  });
  renderRefs("project", variant);
  expect(await screen.findByText("Architecture conflicts · 1")).toBeVisible();
  expect(screen.getByText("Coverage gaps · 2")).toBeVisible();
  expect(screen.queryByText("secret.ts")).toBeNull();
  expect(screen.queryByText("Preview delivery conditions")).toBeNull();
  const dialog = within(await openDetails());
  const button = await dialog.findByRole("button", { name: "Preview delivery conditions" });
  expect(dialog.getAllByRole("option").map(o => o.textContent)).toEqual(["Complete issue"]);
  expect(preview).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(await dialog.findByText("The policy would block this action.")).toBeVisible();
  expect(preview).toHaveBeenCalledExactlyOnceWith("ws", "task", { target_status: "done" }, true);
  fireEvent.click(dialog.getByText("Missing items and next steps · 1"));
  expect(dialog.getByText("Check dependencies")).toBeVisible();
  await act(() => client.invalidateQueries({ queryKey: projectKeys.all("ws") }));
  await waitFor(() => expect(screen.queryByText("The policy would block this action.")).toBeNull());
  expect(preview).toHaveBeenCalledTimes(1);
});

it.each([
  ["off", "Skip checks and audit logging."],
  ["observe", "Record missing items silently and allow the action."],
  ["warn", "Allowed with missing items"],
])("explains %s only after an explicit preview", async (mode, message) => {
  projects.mockResolvedValue({ projects: [{ id: "project", workflow_id: "flow" }] });
  preview.mockResolvedValue({
    release_gate_mode: mode, allowed: true, patches: [],
    missing_items: mode === "off" ? [] : [{ code: "tests_missing", detail: "No evidence", recovery_action: "Add results" }],
  });
  renderRefs("project");
  const dialog = within(await openDetails());
  fireEvent.click(await dialog.findByRole("button", { name: "Preview delivery conditions" }));
  expect(await dialog.findByText(message)).toBeVisible();
  expect(dialog.queryByText("No missing requirements reported.")).toBeNull();
  expect(dialog.queryByText("The policy would block this action.")).toBeNull();
});

it("loads test evidence only for the expanded binding", async () => {
  bindings.mockResolvedValue({ items: [clauseBinding], restrictedCount: 0 });
  trace.mockResolvedValue({ items: [{ bindings: [
    { id: "other", cells: { tests: "verified" }, patches: [] },
    { id: clauseBinding.id, cells: { tests: "unverified" }, patches: [] },
  ] }] });
  renderRefs("project");
  const dialog = within(await openDetails());
  const button = await dialog.findByRole("button", { name: "Tests" });
  expect(trace).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(await dialog.findByText("Unverified")).toBeVisible();
  expect(trace).toHaveBeenCalledExactlyOnceWith("ws", "project", clauseBinding.clauseId, expect.anything());
});

it("shows the candidate once with its sources and the other PR's recovery command", async () => {
  const command = "multica issue boundary-check run task --pr 2 --worktree . --base-sha base";
  boundaryCheck.mockResolvedValue({
    ...report,
    binding_candidates: [{
      clause_id: "clause", page_slug: "rules", section_anchor: "BR-7", revision_number: 2,
      hits: ["api/orders.go", "api/docs.md"].map(path => ({ ...report, path, component_fqn: "orders.api" })),
    }],
    additional_reports: [
      { ...report, pull_request_id: "pr2", pr_number: 2, status: "no_model", stale_model: true, missing_basis: "patch", recovery_action: command },
      { ...report, pull_request_id: "pr3", pr_number: 3, status: "no_model" },
    ],
  });
  renderRefs("project");
  await openDetails();
  const card = within(await screen.findByRole("region", { name: "Architecture check" }));
  fireEvent.click(card.getByText("Possible missing bindings · advisory"));
  expect(card.queryByText(command)).toBeNull();
  fireEvent.click(card.getAllByText("Report and scope")[1]!);
  expect(card.getByText("rules#BR-7@v2")).toBeTruthy();
  expect(card.getByText("api/docs.md → orders.api")).toBeTruthy();
  expect(card.getByText("Passed")).toBeVisible();
  expect(card.getByText(command)).toBeVisible();
  expect(card.getByText("Outdated architecture report")).toBeVisible();
  expect(card.getByText("Missing input", { exact: false })).toBeVisible();
  expect(card.queryByText("#3")).toBeNull();
});

it.each([
  ["repository_out_of_scope", "This repository is outside the model’s scope."],
  ["paths_out_of_scope", "All changes are outside the model’s scope."],
])("keeps the changed paths collapsed for %s and preserves stale recovery instructions", async (reason, explanation) => {
  const outside = { ...report, status: "not_applicable",
    changed_paths: ["docs/index.md"], boundary_scope: { repository: "example.org/team/docs", reason, excluded_paths: [] } };
  boundaryCheck.mockResolvedValue({ ...outside, additional_reports: [
    { ...outside, pull_request_id: "pr2", pr_number: 2, stale_patch: true, missing_basis: "patch", recovery_action: "recheck PR 2" },
  ] });
  renderRefs("project", "page");
  await openDetails();
  const card = within(await screen.findByRole("region", { name: "Architecture check" }));
  expect(card.queryByText("Passed")).toBeNull();
  expect(card.queryByText("Uncovered")).toBeNull();
  fireEvent.click(card.getByText("Report and scope"));
  expect(card.getByText("recheck PR 2")).toBeVisible();
  const row = card.getByRole("button", { name: "PR #1 · No architecture check needed" });
  expect(row).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(row);
  const details = within(document.getElementById(row.getAttribute("aria-controls")!)!);
  expect(details.getByText(explanation)).toBeVisible();
  expect(details.queryByText("docs/index.md")).toBeNull();
  fireEvent.click(details.getByRole("button", { name: "Out of scope · 1" }));
  expect(details.getByText("docs/index.md")).toBeVisible();
  expect(details.getByText("example.org/team/docs")).toBeVisible();
});

it("groups only matching gaps in peek and keeps risks visible alongside excluded paths", async () => {
  const gap = { kind: "uncovered", rule: "incomplete_analysis", missing_basis: "Import analysis", recovery_action: "Supply imports" };
  boundaryCheck.mockResolvedValue({
    ...report, status: "not_applicable", boundary_scope: { reason: "paths_out_of_scope", excluded_paths: [] },
    additional_reports: [{ ...report, pull_request_id: "pr2", pr_number: 2, status: "violated",
      changed_paths: ["entry.ts", "notes.md"], boundary_scope: { excluded_paths: ["notes.md"] }, forbidden_count: 1, unknown_count: 1, uncovered_count: 3,
      findings: [
        { ...gap, file: "one.ts", line: 3, column: 2 }, { ...gap, file: "two.ts" },
        { ...gap, file: "package.json", missing_basis: "Manifest", recovery_action: "Restore manifest" },
        { kind: "unknown", rule: "unresolved_dependency", file: "entry.ts", line: 7 },
        { kind: "forbidden", rule: "missing_directed_relation", file: "entry.ts", line: 4, source: "ui", target: "db", dependency: "./db" },
      ] }],
  });
  renderRefs("project", "peek");
  await openDetails();
  const card = within(await screen.findByRole("region", { name: "Architecture check" }));
  expect(card.getByText("Violation")).toBeVisible();
  expect(card.queryByText("entry.ts:4")).toBeNull();
  fireEvent.click(card.getByText("View evidence"));
  expect(card.getByText("entry.ts:4")).toBeVisible();
  expect(card.queryByText("entry.ts:7")).toBeNull();
  fireEvent.click(card.getByText("Unknown · 1"));
  expect(card.getByText("entry.ts:7")).toBeVisible();
  expect(card.getByText("ui → db")).toBeVisible();
  expect(card.getByText("./db")).toBeVisible();
  expect(card.queryByText("package.json")).toBeNull();
  expect(card.queryByText("two.ts")).toBeNull();
  fireEvent.click(card.getByText("Uncovered · 2"));
  for (const text of ["one.ts:3:2", "two.ts", "Import analysis", "Supply imports"]) expect(card.getByText(text)).toBeVisible();
  expect(card.queryByText("Restore manifest")).toBeNull();
  fireEvent.click(card.getByText("Uncovered · 1"));
  expect(card.getByText("package.json")).toBeVisible();
  fireEvent.click(card.getByText("Report and scope"));
  fireEvent.click(card.getByRole("button", { name: "Out of scope · 1" }));
  expect(card.getByText("notes.md")).toBeVisible();
  fireEvent.click(card.getByRole("button", { name: "PR #1 · No architecture check needed" }));
  expect(card.getByText("All changes are outside the model’s scope.")).toBeVisible();
});

it.each([
  ["passed_with_unknowns", "Incomplete coverage"],
  ["passed", "Passed"],
  ["missing", null],
])("separates a missing current patch from the original %s conclusion", async (status, prior) => {
  boundaryCheck.mockResolvedValue({ ...report, status, missing_basis: "patch", stale_model: !!prior });
  renderRefs("project");
  const dialog = within(await openDetails());
  const card = within(await dialog.findByRole("region", { name: "Architecture check" }));
  expect(card.getByText(prior ? "Outdated architecture report" : "Missing input")).toBeVisible();
  expect(card.queryByText("Original decision", { exact: false })).toBeNull();
  fireEvent.click(card.getByText("Report and scope"));
  if (prior) expect(card.getByText(`Original decision · ${prior}`)).toBeVisible();
  else expect(card.queryByText("Original decision", { exact: false })).toBeNull();
});

it("keeps boundary evidence visible when the patch and model have changed", async () => {
  boundaryCheck.mockResolvedValue({
    status: "violated", base_sha: "aabbccdd", head_sha: "11223344", stale_patch: true, stale_model: true, missing_basis: "patch",
    c4_page_slug: "design", c4_revision_number: 3, allowed_count: 0, forbidden_count: 1, unknown_count: 0, uncovered_count: 1,
    findings: [
      { kind: "forbidden", rule: "missing_directed_relation", file: "api/main.go", line: 12, source: "api", target: "db" },
      { kind: "uncovered", rule: "incomplete_analysis", file: "api/run.sh", line: 0 },
    ],
  });
  renderRefs("project");
  await openDetails();
  const card = within(await screen.findByRole("region", { name: "Architecture check" }));
  expect(card.queryByText("api/main.go:12")).toBeNull();
  fireEvent.click(card.getByText("Report and scope"));
  expect(card.getByText("Original decision · Violation")).toBeVisible();
  fireEvent.click(card.getByText("View evidence"));
  fireEvent.click(card.getByText("Uncovered · 1"));
  expect(card.getByText("api/main.go:12")).toBeTruthy();
  expect(card.getByText("api → db")).toBeTruthy();
  expect(card.getByText("api/run.sh")).toBeTruthy();
  expect(card.getByText("design · v3")).toBeTruthy();
  expect(card.getByText("The PR comparison has changed. Recheck the patch.")).toBeTruthy();
  expect(card.getByText("This model differs from the applicable revision.")).toBeTruthy();
});

it.each([
  { projectId: "disabled", status: 403, message: "You don’t have access to all linked clauses." },
  { projectId: null, status: 500, message: "Couldn’t load verdicts." },
])("keeps read-only verdict errors visible and retryable after $status", async ({ projectId, status, message }) => {
  config.mockResolvedValue({ engineering: { enabled: false }, issueMilestones: {} });
  client.setQueryDefaults(projectKeys.all("ws"), { retry: false });
  verdicts.mockRejectedValueOnce(new ApiError("unavailable", status, "Error"));
  renderRefs(projectId);
  expect(await screen.findByText(message)).toBeVisible();
  const dialog = within(await openDetails());
  expect(dialog.getByText(message)).toBeVisible();
  fireEvent.click(dialog.getByRole("button", { name: "Retry" }));
  expect(await dialog.findByText("No verdicts recorded yet.")).toBeVisible();
  expect(verdicts).toHaveBeenCalledTimes(2);
});

it.each([null, "project"])("omits empty history when engineering is unavailable for project %s", async (projectId) => {
  config.mockResolvedValue(null);
  client.setQueryData(sharedKey, { items: [ref] });
  renderRefs(projectId);
  if (projectId) await waitFor(() => expect(config).toHaveBeenCalledWith("ws", projectId));
  else expect(config).not.toHaveBeenCalled();
  expect(refs).not.toHaveBeenCalled();
  await waitFor(() => expect(bindings).toHaveBeenCalledWith("ws", "task"));
  expect(receipts).not.toHaveBeenCalled();
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
  expect(document.querySelector("[data-issue-engineering-section]")).toBeNull();
});

it.each([
  { projectId: null, closed: true },
  { projectId: null, closed: false },
  { projectId: "project", closed: true },
  { projectId: "project", closed: false },
])("shows read-only delivery versions for $projectId with closed=$closed", async ({ projectId, closed }) => {
  if (!closed) config.mockResolvedValue({ engineering: { enabled: false }, issueMilestones: {} });
  const history = IssueClauseBindingSchema.parse({ ...clauseBindingWire, historical: true });
  bindings.mockResolvedValue({ items: [history], restrictedCount: 0 });
  renderRefs(projectId, "page", closed);
  await openDetails();
  await openVersions();
  expect(await screen.findByText("Historical binding")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Rules § Release rule" })).toHaveAttribute("href", "/dev/projects/project?tab=wiki&page=rules&section=BR-1&history=1&rev=2");
  expect(screen.getByText("Basis v1 history")).toBeInTheDocument();
  expect(screen.getByText("Target v2 pending")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Unbind BR-1" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit clause binding: BR-1" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Review versions" })).toBeNull();
  if (!projectId || !closed) expect(screen.queryByRole("button", { name: "Bind clause" })).toBeNull();
  if (projectId && !closed) expect(screen.getByText("Historical binding").closest("article")).toHaveTextContent("Enable Engineering in both projects");
});

it("keeps a reopened issue's delivery project and receipts visible without a configured destination", async () => {
  config.mockResolvedValue(null);
  projects.mockResolvedValue({ projects: [{ id: "project", title: "Checkout" }] });
  bindings.mockResolvedValue({ items: [{ ...clauseBinding, historical: true, targetDisabled: true, target: clauseBinding.latestEffective }], restrictedCount: 0 });
  receipts.mockResolvedValue([{
    id: "r", issue_project_id: "project", task_id: "claim-id", workflow_step: "qa", snapshot_sha256: "digest",
    assembled_clauses: [{ clause_key: "BR-1", revision_number: 2 }], omitted_clauses: [{ clause_key: "BR-2", revision_number: 4 }],
  }]);
  renderRefs("destination", "peek");
  await openDetails();
  await openVersions();
  expect(await screen.findByText("Historical binding")).toBeVisible();
  expect(screen.getByText("Target v3")).toBeVisible();
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByRole("button", { name: "Bind clause" })).toBeNull();
  expect(receipts).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Delivery receipts" }));
  expect(await screen.findByRole("link", { name: "Delivery project · Checkout" })).toHaveAttribute("href", "/dev/projects/project");
  expect(screen.getByText("Run claim-id · Snapshot digest")).toBeVisible();
  expect(screen.getByText("Delivered · BR-1 v2")).toBeVisible();
  expect(screen.getByText("Omitted · BR-2 v4")).toBeVisible();
  bindings.mockResolvedValue({ items: [], restrictedCount: 1 });
  receipts.mockResolvedValue([]);
  await act(() => client.invalidateQueries({ queryKey: projectKeys.all("ws") }));
  expect(await screen.findByText("Restricted cross-project clauses: 1")).toBeVisible();
  expect(screen.queryByText("Delivered · BR-1 v2")).toBeNull();
});

it("opens the delivered revision while a newer draft is being edited", async () => {
  bindings.mockResolvedValue({ items: [{ ...clauseBinding, pinnedRevision: true }], restrictedCount: 0 });
  renderRefs("project");
  await openDetails();
  expect(await screen.findByRole("link", { name: "Rules § Release rule" })).toHaveAttribute("href", "/dev/projects/project?tab=wiki&page=rules&section=BR-1&history=1&rev=2");
  expect(screen.queryByText("Historical binding")).toBeNull();
});

it("explains why a disabled project offers no clauses", async () => {
  clauses.mockRejectedValue(new ApiError("disabled", 409, "Conflict", { code: "engineering_disabled" }));
  renderRefs("project");
  await openDetails();
  fireEvent.click(await screen.findByRole("button", { name: "Bind clause" }));
  expect(await screen.findByText("Engineering is not enabled")).toBeVisible();
  expect(clauses).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
});

it.each([
  ["engineering_disabled", "Enable Engineering in both projects"],
  ["baseline_binding_historical", "new issue in this project"],
])("explains %s when a project changes after opening the binding dialog", async (code, reason) => {
  projects.mockResolvedValue({ projects: [{ id: "project", title: "Current" }] });
  clauses.mockResolvedValue([{ id: "c", clause_key: "BR-1", title: "Refunds", effective: clauseBindingWire.latest_effective }]);
  createBinding.mockRejectedValue(new ApiError("conflict", 409, "Conflict", { code }));
  renderRefs("project");
  await openDetails();
  fireEvent.click(await screen.findByRole("button", { name: "Bind clause" }));
  fireEvent.click(await screen.findByText("Refunds"));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(reason);
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  expect(createBinding).toHaveBeenCalledTimes(1);
  if (code === "baseline_binding_historical") {
    fireEvent.click(screen.getByRole("button", { name: "Verifies" }));
  } else {
    const refresh = () => client.invalidateQueries({ queryKey: projectKeys.wikiClauses("ws", "project") });
    clauses.mockRejectedValueOnce(new ApiError("disabled", 409, "Conflict", { code }));
    await act(refresh);
    expect(await screen.findByText("Engineering is not enabled")).toBeVisible();
    expect(screen.queryByText("Refunds")).toBeNull();
    await act(refresh);
    fireEvent.click(await screen.findByText("Refunds"));
    expect(clauses).toHaveBeenCalledTimes(3);
  }
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
});

it("skips requests and hides the section for guest users", () => {
  isGuest.mockReturnValue(true);
  renderRefs("project");
  expect(config).not.toHaveBeenCalled();
  expect(verdicts).not.toHaveBeenCalled();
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

it.each([
  { label: "No milestone", milestone: null },
  { label: "M2 · Launch", milestone: 2 },
])("sets $label through the compact overflow submenu", async ({ label, milestone }) => {
  config.mockResolvedValue({
    engineering: { enabled: true, currentStage: 1, stages: [
      { stage: 1, title: "Foundation", goal: "" },
      { stage: 2, title: "Launch", goal: "" },
    ] },
    issueMilestones: { a: 1, b: 1 },
  });
  const saved = vi.fn();
  renderWithI18n(<QueryClientProvider client={client}>
    <DropdownMenu open>
      <DropdownMenuContent>
        <LabrastroBatchMilestoneAction projectId="project" issueIds={["a", "b"]} triggerRender="submenu" onSaved={saved} />
      </DropdownMenuContent>
    </DropdownMenu>
  </QueryClientProvider>);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Milestone" }));
  expect(await screen.findByRole("menuitemradio", { name: "M1 · Foundation" })).toHaveAttribute("aria-checked", "true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: label }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(setMilestones).toHaveBeenCalledExactlyOnceWith("ws", "project", { issueIds: ["a", "b"], milestone });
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
  await openDetails();
  expect(await screen.findByRole("link", { name: /Release steps/ })).toBeInTheDocument();
});

it("drops an unlinked reference when the mounted sidebar's shared cache is invalidated", async () => {
  client.setQueryData(sharedKey, { items: [ref] });
  renderRefs("project");
  await openDetails();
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
  await openDetails();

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
  await openDetails();
  await openVersions();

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
  await openDetails();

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

it("opens the bound impact preview in a standalone issue window without a dashboard", async () => {
  bindings.mockResolvedValue({ items: [{ ...clauseBinding, targetProjectId: "target" }], restrictedCount: 0 });
  previewWikiImpact.mockResolvedValue({
    page_slug: "rules", from_revision: 1, to_revision: 2, outcome: "affected",
    semantic_changes: [], paths: [], actions: [], recorded_actions: [], historical_issues: [],
    in_flight_issues: [{
      issue_id: "related", identifier: "EX-2", title: "Apply rule", status: "in_progress",
      status_category: "started", links: [],
    }],
    existing_implementations: [], verification_entries: [], uncertainties: { unregistered: [] },
  });
  renderRefs("project", "page");
  await openDetails();
  await openVersions();
  fireEvent.click(await screen.findByRole("button", { name: "Preview impact" }));
  await waitFor(() => expect(previewWikiImpact).toHaveBeenCalledWith("ws", "target", {
    page_slug: "rules", issue_id: "task", clause_id: "clause-1",
  }, expect.any(AbortSignal)));
  const dialog = (await screen.findByText("In Progress")).closest('[role="dialog"]')! as HTMLElement;
  expect(await within(dialog).findByText("In Progress")).toBeInTheDocument();
  expect(dialog).toHaveTextContent("rules");
});

it("edits versions and unbinds through the existing binding routes", async () => {
  bindings.mockResolvedValue({ items: [clauseBinding], restrictedCount: 0 });
  renderRefs("project");
  await openDetails();
  await openVersions();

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

it.each([
  { relation: "changes", target: clauseBindingWire.target, basisId: "version-3", targetId: "version-2" },
  { relation: "changes", target: clauseBindingWire.latest_effective, basisId: "version-1", targetId: "version-3" },
  { relation: "changes", target: { ...clauseBindingWire.target, version_state: "superseded" }, matches: true, basisId: "version-1", targetId: "version-2" },
  { relation: "follows", target: clauseBindingWire.basis, basisId: "version-3", targetId: "version-3" },
])("reviews $relation versions when the target is $target.version_state", async ({ relation, target, matches, basisId, targetId }) => {
  const binding = IssueClauseBindingSchema.parse({
    ...clauseBindingWire, relation_kind: relation, target, target_clause_version_id: target.id, target_matches_effective: matches,
  });
  bindings.mockResolvedValue({ items: [binding], restrictedCount: 0 });
  renderRefs("project");
  await openDetails();
  await openVersions();

  fireEvent.click(await screen.findByRole("button", { name: "Review versions" }));
  expect(screen.getByLabelText("Basis")).toHaveValue(basisId);
  expect(screen.getByLabelText("Target")).toHaveValue(targetId);
  expect(updateBinding).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(updateBinding).toHaveBeenCalledExactlyOnceWith("ws", "task", "binding-1", {
    projectId: "project", clauseId: "clause-1", relationKind: relation,
    basisVersionId: basisId, targetVersionId: targetId,
  }));
});

it("revalidates on project access changes and hides stale titles until the response is verified", async () => {
  client.setQueryDefaults(["projects"], { retry: false });
  const refresh = Promise.withResolvers<{ items: []; restrictedCount: number }>();
  bindings.mockResolvedValueOnce({ items: [clauseBinding], restrictedCount: 0 });
  bindings.mockImplementationOnce(() => refresh.promise);
  renderRefs("project");
  await openDetails();
  expect(await screen.findByRole("link", { name: "Rules § Release rule" })).toBeInTheDocument();

  act(() => { void client.invalidateQueries({ queryKey: projectKeys.all("ws") }); });
  await waitFor(() => expect(screen.queryByRole("link", { name: "Rules § Release rule" })).not.toBeInTheDocument());
  expect(screen.getByLabelText("Loading clause bindings...")).toBeInTheDocument();
  await act(async () => { refresh.resolve({ items: [], restrictedCount: 1 }); });
  expect(await screen.findByText("Restricted cross-project clauses: 1")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Rules § Release rule" })).not.toBeInTheDocument();
  expect(bindings).toHaveBeenCalledTimes(2);
});

it("refetches on remount and never revives cached titles after a failed permission check", async () => {
  client.setQueryDefaults(["projects"], { retry: false });
  bindings.mockResolvedValueOnce({ items: [clauseBinding], restrictedCount: 0 });
  const first = renderRefs("project");
  await openDetails();
  expect(await screen.findByRole("link", { name: "Rules § Release rule" })).toBeInTheDocument();
  first.unmount();

  bindings.mockRejectedValueOnce(new Error("revoked"));
  renderRefs("project", "peek");
  await openDetails();
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load clause bindings. Try again.");
  expect(screen.queryByRole("link", { name: "Rules § Release rule" })).not.toBeInTheDocument();
  expect(bindings).toHaveBeenCalledTimes(2);
});

it("preserves target-only verifies and unchanged follows versions", async () => {
  const verifies = {
    ...clauseBinding, relationKind: "verifies" as const,
    basisVersionId: null, basis: null, targetVersionId: "version-2", basisSuperseded: false,
  };
  bindings.mockResolvedValueOnce({ items: [verifies], restrictedCount: 0 });
  renderRefs("project");
  await openDetails();
  await openVersions();
  fireEvent.click(await screen.findByRole("button", { name: "Edit clause binding: BR-1" }));
  expect(screen.getByLabelText("Target")).toHaveValue("version-2");
  expect(screen.queryByLabelText("Basis")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(updateBinding).toHaveBeenLastCalledWith("ws", "task", "binding-1", {
    projectId: "project", clauseId: "clause-1", relationKind: "verifies",
    basisVersionId: null, targetVersionId: "version-2",
  }));

  const follows = { ...clauseBinding, relationKind: "follows" as const, basisSuperseded: false };
  bindings.mockResolvedValueOnce({ items: [follows], restrictedCount: 0 });
  cleanup();
  client.clear();
  renderRefs("project");
  await openDetails();
  await openVersions();
  fireEvent.click(await screen.findByRole("button", { name: "Edit clause binding: BR-1" }));
  expect(screen.getByLabelText("Basis")).toHaveValue("version-1");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(updateBinding).toHaveBeenLastCalledWith("ws", "task", "binding-1", {
    projectId: "project", clauseId: "clause-1", relationKind: "follows",
    basisVersionId: "version-1", targetVersionId: "version-2",
  }));
});

it("roundtrips handler verifies basis and server-defaulted follows targets", async () => {
  const verifies = IssueClauseBindingSchema.parse({
    ...clauseBindingWire, relation_kind: "verifies", basis_superseded: false,
    basis_clause_version_id: "version-1", target_clause_version_id: "version-3",
    target: { id: "version-3", revision_number: 3, version_state: "effective" },
  });
  bindings.mockResolvedValueOnce({ items: [verifies], restrictedCount: 0 });
  renderRefs("project");
  await openDetails();
  await openVersions();
  fireEvent.click(await screen.findByRole("button", { name: "Edit clause binding: BR-1" }));
  expect(screen.getByLabelText("Basis")).toHaveValue("version-1");
  expect(screen.getByLabelText("Target")).toHaveValue("version-3");
  expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(updateBinding).toHaveBeenLastCalledWith("ws", "task", "binding-1", {
    projectId: "project", clauseId: "clause-1", relationKind: "verifies",
    basisVersionId: "version-1", targetVersionId: "version-3",
  }));

  const follows = IssueClauseBindingSchema.parse({
    ...clauseBindingWire, relation_kind: "follows", basis_superseded: false,
    basis_clause_version_id: null, target_clause_version_id: "version-3", basis: null,
    target: { id: "version-3", revision_number: 3, version_state: "effective" },
  });
  bindings.mockResolvedValueOnce({ items: [follows], restrictedCount: 0 });
  cleanup();
  client.clear();
  renderRefs("project");
  await openDetails();
  await openVersions();
  fireEvent.click(await screen.findByRole("button", { name: "Edit clause binding: BR-1" }));
  expect(screen.getByLabelText("Basis")).toHaveValue("");
  expect(screen.getByLabelText("Target")).toHaveValue("version-3");
  expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(updateBinding).toHaveBeenLastCalledWith("ws", "task", "binding-1", {
    projectId: "project", clauseId: "clause-1", relationKind: "follows",
    basisVersionId: null, targetVersionId: "version-3",
  }));
});

it.each(["project", "engineering"] as const)("clears an open add dialog throughout %s access revalidation and a 404", async (root) => {
  client.setQueryDefaults(["projects"], { retry: false });
  const restricted: WikiClause = {
    id: "restricted-clause", clause_key: "BR-9", title: "Restricted rule",
    effective: { id: "version-9", revision_number: 9, version_state: "effective" }, approved_pending: null, versions: [],
  };
  const fresh: WikiClause = {
    id: "fresh-clause", clause_key: "BR-10", title: "Fresh rule",
    effective: { id: "version-10", revision_number: 10, version_state: "effective" }, approved_pending: null, versions: [],
  };
  const refresh = Promise.withResolvers<WikiClause[]>();
  projects.mockResolvedValue({ projects: [{ id: "project", title: "Current" }, { id: "target", title: "Target" }] });
  clauses.mockImplementation(async (_ws: string, project: string) => project === "target" ? [restricted] : []);
  renderRefs("project");
  await openDetails();
  fireEvent.click(await screen.findByRole("button", { name: "Bind clause" }));
  fireEvent.change(await screen.findByLabelText("Target project"), { target: { value: "target" } });
  fireEvent.click(await screen.findByText("Restricted rule"));
  expect(document.querySelector('[data-clause-id="restricted-clause"]')).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();

  clauses.mockImplementationOnce(() => refresh.promise);
  projects.mockResolvedValue({ projects: [{ id: "project", title: "Current" }] });
  const queryKey = root === "project" ? projectKeys.all("ws") : projectKeys.engineeringRoot("ws");
  act(() => { void client.invalidateQueries({ queryKey }); });
  await waitFor(() => expect(clauses.mock.calls.filter((call) => call[1] === "target")).toHaveLength(2));
  expect(screen.queryByText("Restricted rule")).not.toBeInTheDocument();
  expect(within(screen.getByRole("listbox", { name: "Clause" })).queryByRole("option")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

  await act(async () => { refresh.reject(new ApiError("revoked", 404, "Not Found")); await Promise.resolve(); });
  if (root === "engineering") {
    expect(await screen.findByText("Couldn't load clause bindings. Try again.")).toBeInTheDocument();
  } else {
    await waitFor(() => expect(screen.getByLabelText("Target project")).toHaveValue("project"));
  }
  expect(screen.queryByText("Restricted rule")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

  clauses.mockResolvedValueOnce([fresh]);
  act(() => { void client.invalidateQueries({ queryKey }); });
  const freshTitle = await screen.findByText("Fresh rule");
  expect(freshTitle).toBeInTheDocument();
  expect(screen.queryByText("Restricted rule")).not.toBeInTheDocument();
  expect(screen.getByLabelText("Target project")).toHaveValue(root === "project" ? "project" : "target");
  const freshOption = document.querySelector('[data-clause-id="fresh-clause"]');
  expect(freshOption).toHaveAttribute("aria-selected", "false");
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  fireEvent.click(freshTitle);
  expect(freshOption).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(createBinding).toHaveBeenCalledExactlyOnceWith("ws", "task", {
    projectId: root === "project" ? "project" : "target", clauseId: "fresh-clause", relationKind: "follows",
    basisVersionId: "version-10", targetVersionId: "version-10",
  }));
});

it("uses semantic supersession and labels retired clauses without a stale warning", async () => {
  bindings.mockResolvedValueOnce({ items: [{ ...clauseBinding, basisSuperseded: false }], restrictedCount: 0 });
  renderRefs("project");
  await openDetails();
  await openVersions();
  expect(await screen.findByRole("link", { name: "Rules § Release rule" })).toBeInTheDocument();
  expect(screen.queryByText("Basis superseded", { exact: false })).not.toBeInTheDocument();
  expect(screen.queryByRole("status")).not.toBeInTheDocument();

  bindings.mockResolvedValueOnce({ items: [{
    ...clauseBinding, basisSuperseded: false, latestEffective: null,
    basis: { id: "version-1", revisionNumber: 1, versionState: "retired" as const },
  }], restrictedCount: 0 });
  cleanup();
  client.clear();
  renderRefs("project");
  await openDetails();
  await openVersions();
  expect(await screen.findByRole("link", { name: "Rules § Release rule" })).toBeInTheDocument();
  expect(screen.getByText("retired", { exact: false })).toBeInTheDocument();
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("Enter confirms the highlighted clause and submits its id", async () => {
  clauses.mockResolvedValue([
    { id: "clause-1", clause_key: "BR-1", title: "First rule", effective: { id: "version-1", revision_number: 1, version_state: "effective" }, approved_pending: null, versions: [] },
    { id: "clause-2", clause_key: "BR-2", title: "Second rule", effective: { id: "version-2", revision_number: 1, version_state: "effective" }, approved_pending: null, versions: [] },
  ]);
  renderRefs("project");
  await openDetails();
  fireEvent.click(await screen.findByRole("button", { name: "Bind clause" }));
  const search = await screen.findByPlaceholderText("Search clauses");
  await screen.findByText("First rule");
  fireEvent.keyDown(search, { key: "ArrowDown" });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(document.querySelector('[data-clause-id="clause-1"]')).toHaveAttribute("aria-selected", "true");
  expect(document.querySelector('[data-clause-id="clause-2"]')).toHaveAttribute("aria-selected", "false");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(createBinding).toHaveBeenCalledExactlyOnceWith("ws", "task", expect.objectContaining({
    clauseId: "clause-1", relationKind: "follows",
  })));
});

it("offers retry after a binding read failure", async () => {
  client.setQueryDefaults(["projects"], { retry: false });
  bindings.mockRejectedValueOnce(new Error("offline"));
  renderRefs("project");
  await openDetails();
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load clause bindings. Try again.");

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
  await openDetails();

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
