import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { EngineeringConfig, EngineeringPendingIssue, IssueGraphNode } from "@multica/core/api";
import { IssueReleaseCheck } from "../../issues/components/issue-release-check";
import { EngineeringReleasePolicy } from "./engineering-release-policy";
import { issueStatusKeys } from "@multica/core/issue-statuses";
import { issueWorkflowKeys } from "@multica/core/issue-workflows";
import { projectKeys, releasePolicyOptions } from "@multica/core/projects/queries";
import { EngineeringViewsProvider } from "../../layout/dashboard-layout";
import { renderWithI18n } from "../../test/i18n";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { EngineeringBoard } from "./engineering-board";
import { EngineeringSettings } from "./engineering-settings";
import { buildEngineeringRoadmap, resolveEngineeringIssueMilestones } from "./wiki/engineering-utils";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({ getActorName: () => "Alice" }),
}));
vi.mock("../../common/actor-avatar", () => ({ ActorAvatar: () => null }));
vi.mock("@multica/ui/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render }: { render: React.ReactNode }) => <>{render}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const navAdapter: NavigationAdapter = {
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  pathname: "/acme/projects/p1",
  searchParams: new URLSearchParams(),
  hash: "",
  getShareableUrl: (path) => path,
};

const makeNode = (id: string, stage: number, status: string, statusCategory: string): IssueGraphNode => ({
  id,
  identifier: `OL-${id}`,
  title: `Task ${id}`,
  stage,
  status,
  statusCategory,
  parentIssueId: null,
  projectId: "p1",
  assignee: null,
  runSummary: { running: 0, dispatched: 0 },
} as unknown as IssueGraphNode);

const baseConfig: EngineeringConfig = {
  projectId: "p1",
  workspaceId: "ws-1",
  enabled: true,
  currentStage: 1,
  modeSummary: "Ship clean",
  deciderMemberIds: [],
  stages: [
    { stage: 1, title: "Foundation", goal: "Core APIs" },
    { stage: 2, title: "Polish", goal: "UX pass" },
    { stage: 3, title: "Release", goal: "GA" },
  ],
};

describe("EngineeringBoard", () => {
  function renderBoard(search = "") {
    const roadmap = buildEngineeringRoadmap(
      [
        makeNode("1", 1, "in_progress", "started"),
        makeNode("2", 2, "todo", "unstarted"),
      ],
      baseConfig.stages,
      1,
      { "1": 1, "2": 2 },
    );
    const onOpenIssues = vi.fn();
    const onSummarySave = vi.fn(async () => true);
    const qc = new QueryClient();
    renderWithI18n(
      <QueryClientProvider client={qc}>
        <NavigationProvider value={{ ...navAdapter, searchParams: new URLSearchParams(search) }}>
          <EngineeringViewsProvider>
            <EngineeringBoard
              workspaceSlug="acme"
              workspaceId="ws-1"
              roadmap={roadmap}
              currentStage={1}
              modeSummary="Ship clean"
              canDecide
              saving={false}
              onSummarySave={onSummarySave}
              onAdvanceStage={vi.fn(async () => true)}
              issues={[]}
              reviewStage={null}
              decisionLoading={false}
              decisionError={false}
              onRetryDecisions={vi.fn()}
              wikiPageCount={2}
              latestWikiPage={{ title: "Architecture", slug: "arch", updatedAt: "" }}
              wikiLoading={false}
              onOpenIssues={onOpenIssues}
              onOpenWiki={vi.fn()}
            />
          </EngineeringViewsProvider>
        </NavigationProvider>
      </QueryClientProvider>,
    );

    return { onOpenIssues, onSummarySave };
  }

  it("previews the milestone linked from the Wiki on first render", () => {
    renderBoard("?tab=overview&milestone=2");
    expect(screen.getByText("Task 2")).toBeInTheDocument();
    expect(screen.queryByText("Task 1")).toBeNull();
  });

  it("saves an empty strategy when the draft is cleared", async () => {
    const { onSummarySave } = renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "Delivery strategy" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit strategy" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSummarySave).toHaveBeenCalledWith(""));
  });

  it("previews stages in place, routes buckets/tasks to Issues, and omits All activity", () => {
    const { onOpenIssues } = renderBoard();
    const row = screen.getByText("Task 1").closest("li")!;
    expect(within(row).getByText("In Progress")).toBeInTheDocument();
    expect(row.querySelector('[data-mc="status-icon"]')).toBeInTheDocument();
    expect(screen.queryByText("Task 2")).not.toBeInTheDocument();
    expect(screen.getByText("Architecture")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /All activity/i })).not.toBeInTheDocument();

    fireEvent.click(document.querySelector('[data-stage-pill="2"]')!);
    expect(screen.getByText("Task 2")).toBeInTheDocument();
    expect(screen.queryByText("Task 1")).not.toBeInTheDocument();

    fireEvent.click(document.querySelector('[data-board-bucket="todo"]')!);
    fireEvent.click(screen.getByRole("button", { name: "View all milestone tasks →" }));
    expect(onOpenIssues.mock.calls).toEqual([[2, ["todo"]], [2]]);
  });

  it.each([
    { stages: [baseConfig.stages[0]!, baseConfig.stages[2]!], next: 3, action: "Review M1 and unlock the next milestone", confirm: "Unlock M3" },
    { stages: baseConfig.stages.slice(0, 1), next: 2, action: "Review M1 and complete all milestones", confirm: "Confirm completion" },
  ])("reviews M1 via $confirm", async ({ stages, next, action, confirm }) => {
    const roadmap = buildEngineeringRoadmap([makeNode("1", 1, "done", "done")], stages, 1, { "1": 1 });
    const onAdvanceStage = vi.fn(async () => true);
    const qc = new QueryClient();
    renderWithI18n(
      <QueryClientProvider client={qc}>
        <NavigationProvider value={navAdapter}>
          <EngineeringBoard
            workspaceSlug="acme"
            workspaceId="ws-1"
            roadmap={roadmap}
            currentStage={1}
            modeSummary="Ship clean"
            canDecide
            saving={false}
            onSummarySave={vi.fn(async () => true)}
            onAdvanceStage={onAdvanceStage}
            issues={[]}
            reviewStage={1}
            decisionLoading={false}
            decisionError={false}
            onRetryDecisions={vi.fn()}
            wikiPageCount={0}
            latestWikiPage={null}
            wikiLoading={false}
            onOpenIssues={vi.fn()}
            onOpenWiki={vi.fn()}
          />
        </NavigationProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: action }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: confirm }));
    await waitFor(() => expect(onAdvanceStage).toHaveBeenCalledWith(next));
  });

  it("isolates future milestone blockers from the current stage while revealing them on milestone preview", () => {
    const stages = [...baseConfig.stages, { stage: 4, title: "Scale", goal: "Rollout" }];
    const nodes: IssueGraphNode[] = [
      makeNode("m1-done", 0, "done", "done"),
      makeNode("m2-done", 0, "done", "done"),
      { ...makeNode("476", 2, "blocked", "started"), parentIssueId: "m2-done" },
      makeNode("m3-done", 0, "done", "done"),
      { ...makeNode("301", 1, "todo", "unstarted"), parentIssueId: "m3-done" },
      makeNode("474", 0, "blocked", "started"),
    ];
    const bindings = { "m1-done": 1, "m2-done": 2, "m3-done": 3, "474": 4 };
    const blockedIssues = [
      { id: "474", identifier: "PPTM-474", title: "M4 root blocker", status: "blocked", comment: null, parent_issue_id: null },
      { id: "476", identifier: "PPTM-476", title: "M2 child blocker", status: "blocked", comment: null, parent_issue_id: "m2-done" },
    ] satisfies EngineeringPendingIssue[];
    const onRetryDecisions = vi.fn();
    const qc = new QueryClient();
    const board = (issues: EngineeringPendingIssue[], issueMilestones: Readonly<Record<string, number>>, reviewStage: number | null, state: { currentStage?: number; loading?: boolean; error?: boolean; empty?: boolean } = {}) => (
      <QueryClientProvider client={qc}>
        <NavigationProvider value={navAdapter}>
          <EngineeringBoard
            workspaceSlug="acme" workspaceId="ws-1" currentStage={state.currentStage ?? 1}
            roadmap={state.empty ? buildEngineeringRoadmap([], [], 1) : buildEngineeringRoadmap(nodes, stages, state.currentStage ?? 1, bindings)}
            modeSummary="Ship clean" canDecide saving={false} onSummarySave={vi.fn(async () => true)}
            onAdvanceStage={vi.fn(async () => true)} issues={issues} issueMilestones={issueMilestones}
            reviewStage={reviewStage} decisionLoading={!!state.loading} decisionError={!!state.error}
            onRetryDecisions={onRetryDecisions} wikiPageCount={0} latestWikiPage={null}
            wikiLoading={false} onOpenIssues={vi.fn()} onOpenWiki={vi.fn()}
          />
        </NavigationProvider>
      </QueryClientProvider>
    );
    const nodeMilestones = resolveEngineeringIssueMilestones(nodes, bindings);
    const resolvedMilestones = resolveEngineeringIssueMilestones(nodes, bindings, blockedIssues);
    const view = renderWithI18n(board(blockedIssues, resolvedMilestones, 1));

    expect(screen.queryByText("PPTM-474")).toBeNull();
    expect(screen.queryByText("PPTM-476")).toBeNull();
    expect(screen.getByRole("button", { name: "Review M1 and unlock the next milestone" })).toBeInTheDocument();
    view.rerender(board([], nodeMilestones, 1, { error: true }));
    expect(screen.getByText("Engineering data is unavailable")).toBeInTheDocument();

    fireEvent.click(document.querySelector('[data-stage-pill="4"]')!);
    view.rerender(board([], nodeMilestones, 1, { loading: true }));
    expect(screen.getByText("Loading the latest context")).toBeInTheDocument();
    fireEvent.click(document.querySelector('[data-stage-pill="3"]')!);
    expect(document.querySelector("[data-board-buckets]")).not.toBeNull();

    fireEvent.click(document.querySelector('[data-stage-pill="4"]')!);
    view.rerender(board([], nodeMilestones, 1, { error: true }));
    expect(screen.getByText("Engineering data is unavailable")).toBeInTheDocument();
    expect(screen.getByText("Tasks waiting for a decision could not be loaded.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryDecisions).toHaveBeenCalledTimes(1);
    fireEvent.click(document.querySelector('[data-stage-pill="3"]')!);
    expect(document.querySelector("[data-board-buckets]")).not.toBeNull();

    fireEvent.click(document.querySelector('[data-stage-pill="4"]')!);
    view.rerender(board(blockedIssues, resolvedMilestones, 1));
    expect(document.querySelector('[data-decision-content="PPTM-474"]')).not.toBeNull();
    expect(screen.queryByText("PPTM-476")).toBeNull();
    expect(screen.queryByRole("button", { name: "Review M1 and unlock the next milestone" })).toBeNull();

    view.rerender(board([], {}, null, { empty: true }));
    expect(screen.queryByText("The project is ready for acceptance and archiving.")).toBeNull();
    view.rerender(board([], nodeMilestones, null, { currentStage: 5, error: true }));
    expect(screen.getByText("All delivery milestones are complete.")).toBeInTheDocument();
    expect(screen.getByText("The project is ready for acceptance and archiving.")).toBeInTheDocument();
    fireEvent.click(document.querySelector('[data-stage-pill="2"]')!);
    expect(screen.queryByText("All delivery milestones are complete.")).toBeNull();
    expect(screen.queryByText("Complete")).toBeNull();
    expect(screen.getByText("Engineering data is unavailable")).toBeInTheDocument();
    expect(screen.getByText("Tasks waiting for a decision could not be loaded.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryDecisions).toHaveBeenCalledTimes(2);
    fireEvent.click(document.querySelector('[data-stage-pill="3"]')!);
    expect(screen.getByText("Complete")).toBeInTheDocument();
    expect(screen.queryByText("Engineering data is unavailable")).toBeNull();
    expect(document.querySelector("[data-board-buckets]")).not.toBeNull();

    const question = { id: "301", identifier: "OL-301", title: "Open question", status: "todo", parent_issue_id: null, comment: null };
    view.rerender(board([question], nodeMilestones, null, { currentStage: 5 }));
    expect(document.querySelector('[data-decision-content="OL-301"]')).not.toBeNull();
    view.rerender(board([question], nodeMilestones, null));
    fireEvent.click(document.querySelector('[data-stage-pill="1"]')!);
    expect(screen.queryByText("On track · No blockers")).toBeNull();
    expect(screen.queryByText("OL-301")).toBeNull();
    fireEvent.click(document.querySelector('[data-stage-pill="3"]')!);
    expect(document.querySelector('[data-decision-content="OL-301"]')).not.toBeNull();

    const carryover = [
      { id: "10", identifier: "OL-10", title: "M1 leftover", status: "blocked", comment: null, parent_issue_id: null },
      { id: "11", identifier: "OL-11", title: "Global blocker", status: "blocked", comment: null, parent_issue_id: null },
      { id: "12", identifier: "OL-12", title: "M2 blocker", status: "blocked", comment: null, parent_issue_id: null },
    ] satisfies EngineeringPendingIssue[];
    view.rerender(board(carryover, { "10": 1, "12": 2 }, null, { currentStage: 2 }));
    expect([...document.querySelectorAll("[data-decision-issue]")].map((el) => el.getAttribute("data-decision-issue"))).toEqual(["OL-10", "OL-11", "OL-12"]);
    expect([...document.querySelectorAll("[data-decision-milestone]")].map((el) => el.textContent)).toEqual(["M1", "No milestone"]);
    fireEvent.click(document.querySelector('[data-stage-pill="1"]')!);
    expect(document.querySelector('[data-decision-content="OL-10"]')).not.toBeNull();
    expect([...document.querySelectorAll("[data-decision-issue]")].map((el) => el.getAttribute("data-decision-issue"))).toEqual(["OL-10"]);
    expect(document.querySelectorAll("[data-decision-milestone]")).toHaveLength(0);
  });
});

describe("EngineeringSettings stage configuration", () => {
  function renderSettings(settings: React.ReactElement, stages: string[] = []) {
    const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
    client.setQueryData(projectKeys.list("ws-1"), { projects: [{ id: "p1", workflow_id: "flow" }] });
    client.setQueryData(issueStatusKeys.list("ws-1"), { statuses: [
      { key: "released", name: "Released", category: "done" }, { key: "qa", name: "QA", category: "started" },
      { key: "summarizing", name: "Summary", category: "started" },
    ] });
    client.setQueryData(issueWorkflowKeys.list("ws-1"), { workflows: [{ id: "flow", steps: stages.map(status_key => ({ status_key })) }] });
    client.setQueryData(releasePolicyOptions("ws-1", "p1").queryKey, {
      release_gate_mode: "observe", require_review: true, require_qa: true, require_tests: true,
      require_decisions: true, require_boundary: true,
    });
    return renderWithI18n(<QueryClientProvider client={client}>{settings}</QueryClientProvider>);
  }
  it.each([false, true])("shows only configured release stages (custom workflow %s)", custom => {
    renderSettings(<>
      <EngineeringReleasePolicy wsId="ws-1" projectId="p1" canDecide />
      <IssueReleaseCheck wsId="ws-1" projectId="p1" issueId="i" issue="OL-1"
        patches={["open", "merged", "closed", "draft", undefined].map((state, i) => ({
          pull_request_id: String(i), number: i + 5, head_sha: "a", base_sha: "b", state, repository: "shop",
        }))} />
    </>, custom ? ["qa", "summarizing", "released"] : ["done"]);
    const preview = within(screen.getByRole("region", { name: "Preview delivery conditions" }));
    expect(preview.getAllByRole("option").map(option => option.textContent))
      .toEqual(custom ? ["QA", "Summary", "Released", "Merge #5 shop"] : ["Complete issue", "Merge #5 shop"]);
    expect(preview.getAllByRole("button")).toHaveLength(1);
    expect(Boolean(screen.queryByText("Entering QA only requires the applicable review. Existing exemptions still apply."))).toBe(custom);
  });

  it("lets deciders add, edit, reorder empty upcoming stages, and switch current stage", async () => {
    const roadmap = buildEngineeringRoadmap([makeNode("1", 1, "in_progress", "started")], baseConfig.stages, 1, { "1": 1 });
    const onChange = vi.fn(async () => true);
    renderSettings(
      <EngineeringSettings
        config={baseConfig}
        roadmap={roadmap}
        stagesLoading={false}
        stagesError={false}
        pending={false}
        open
        onOpenChange={vi.fn()}
        skillBindings={[]}
        skillsLoading={false}
        skillsError={false}
        onSkillsRetry={vi.fn()}
        canDecide
        onChange={onChange}
      />,
    );

    expect(screen.queryByText("Decision makers")).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "Search members" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Disable Engineering" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Observe" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Enforce" })).toBeEnabled();
    const stage1 = document.querySelector('[data-settings-stage="1"]') as HTMLElement;
    const stage2 = document.querySelector('[data-settings-stage="2"]') as HTMLElement;
    expect(within(stage1).getByRole("button", { name: "Move milestone later" })).toBeDisabled();
    expect(within(stage2).getByRole("button", { name: "Move milestone earlier" })).toBeDisabled();

    // Reorder empty upcoming stages 2 and 3.
    fireEvent.click(within(stage2).getByRole("button", { name: "Move milestone later" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({
      stages: [
        { stage: 1, title: "Foundation", goal: "Core APIs" },
        { stage: 2, title: "Release", goal: "GA" },
        { stage: 3, title: "Polish", goal: "UX pass" },
      ],
    }));

    // Switch current stage.
    fireEvent.click(within(stage2).getByRole("button", { name: "Set as current milestone" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ currentStage: 2 }));

    fireEvent.click(within(stage2).getByRole("button", { name: "Delete" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(within(stage2).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(stage1).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("M2 will become the current milestone");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete and unassign" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ stages: baseConfig.stages.slice(1), currentStage: 2 }, ["1"]));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    // Edit stage name & goal.
    fireEvent.click(within(stage1).getByRole("button", { name: "Edit name and goal" }));
    expect(screen.getByLabelText("Milestone name")).toHaveAttribute("maxlength", "60");
    fireEvent.change(screen.getByLabelText("Milestone name"), { target: { value: "Foundation v2" } });
    fireEvent.change(screen.getByLabelText("Milestone goal"), { target: { value: "Updated goal" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({
      stages: [
        { stage: 1, title: "Foundation v2", goal: "Updated goal" },
        { stage: 2, title: "Polish", goal: "UX pass" },
        { stage: 3, title: "Release", goal: "GA" },
      ],
    }));

    // Add a new stage.
    fireEvent.click(screen.getByRole("button", { name: "Add milestone" }));
    fireEvent.change(screen.getByLabelText("Milestone name"), { target: { value: "Post-GA" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({
      stages: [
        ...baseConfig.stages,
        { stage: 4, title: "Post-GA", goal: "" },
      ],
    }));
  });

  it("hides stage mutation controls from non-deciders", () => {
    const roadmap = buildEngineeringRoadmap([], baseConfig.stages, 1);
    renderSettings(
      <EngineeringSettings
        config={baseConfig}
        roadmap={roadmap}
        stagesLoading={false}
        stagesError={false}
        pending={false}
        open
        onOpenChange={vi.fn()}
        skillBindings={[]}
        skillsLoading={false}
        skillsError={false}
        onSkillsRetry={vi.fn()}
        canDecide={false}
        onChange={vi.fn(async () => true)}
      />,
    );

    expect(screen.getByText("Foundation")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enforce" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Disable Engineering" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add milestone" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit name and goal" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set as current milestone" })).not.toBeInTheDocument();
  });
});
