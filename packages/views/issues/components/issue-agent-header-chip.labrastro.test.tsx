// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTask } from "@multica/core/types";
import { createTipAnchorRegistry, type TipAnchorRegistry } from "@multica/core/you-should-know/anchors";
import { TipAnchorRegistryProvider } from "../../you-should-know/anchors/tip-anchor-context";
import { renderWithI18n } from "../../test/i18n";
import { IssueAgentHeaderChip } from "./issue-agent-header-chip";

const mockState = vi.hoisted(() => ({ tasks: [] as unknown[] }));
vi.mock("@multica/core/api", () => ({ api: { listTaskMessages: vi.fn() } }));
vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({
    getActorName: () => "Walt",
    getActorInitials: () => "WA",
    getActorAvatarUrl: () => null,
    hasActor: () => true,
  }),
}));
vi.mock("@multica/core/chat/queries", async () => {
  const actual = await vi.importActual<typeof import("@multica/core/chat/queries")>("@multica/core/chat/queries");
  return { ...actual, taskMessagesOptions: vi.fn(actual.taskMessagesOptions) };
});
vi.mock("@multica/ui/components/ui/popover", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    Popover: ({ children }: { children: React.ReactNode }) => children,
    PopoverTrigger: ({ render, children }: { render: React.ReactElement; children: React.ReactNode }) => React.cloneElement(render, undefined, children),
    PopoverContent: ({ children }: { children: React.ReactNode }) => children,
  };
});
vi.mock("./execution-log-section", () => ({ ActiveTaskRow: () => null }));
vi.mock("./switch-queued-agent-picker", () => ({ SwitchQueuedAgentPicker: () => null }));
vi.mock("../../common/task-transcript/agent-transcript-dialog", () => ({ AgentTranscriptDialog: () => null }));
vi.mock("@tanstack/react-query", async () => {
  const actual = await vi.importActual<typeof import("@tanstack/react-query")>("@tanstack/react-query");
  return {
    ...actual,
    useQuery: (options: { queryKey?: readonly unknown[] }) =>
      options.queryKey?.[0] === "issues" && options.queryKey?.[1] === "tasks"
        ? { data: mockState.tasks }
        : actual.useQuery(options as Parameters<typeof actual.useQuery>[0]),
  };
});

function makeTask(overrides: Partial<AgentTask>): AgentTask {
  return {
    id: "task-1",
    agent_id: "agent-1",
    runtime_id: "runtime-1",
    issue_id: "issue-1",
    status: "running",
    priority: 0,
    dispatched_at: null,
    started_at: "2026-06-08T08:00:00Z",
    completed_at: null,
    result: null,
    error: null,
    created_at: "2026-06-08T08:00:00Z",
    ...overrides,
  };
}

function registeredDescriptors(registry: TipAnchorRegistry) {
  return Object.values(registry.getState().anchors).map((anchor) => anchor.descriptor);
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  mockState.tasks = [];
});

describe("IssueAgentHeaderChip tip anchor (OL-193)", () => {
  it("registers a detail_header anchor while a task is running", () => {
    mockState.tasks = [makeTask({})];
    const registry = createTipAnchorRegistry();
    renderWithI18n(<TipAnchorRegistryProvider registry={registry}><IssueAgentHeaderChip issueId="issue-1" /></TipAnchorRegistryProvider>);
    expect(registeredDescriptors(registry)).toEqual([{ level: "detail_header", issueId: "issue-1" }]);
  });

  it("does not register when the issue is only queued", () => {
    mockState.tasks = [makeTask({ status: "queued" })];
    const registry = createTipAnchorRegistry();
    renderWithI18n(<TipAnchorRegistryProvider registry={registry}><IssueAgentHeaderChip issueId="issue-1" /></TipAnchorRegistryProvider>);
    expect(screen.getByRole("button", { name: "Walt is queued" })).toBeInTheDocument();
    expect(registeredDescriptors(registry)).toEqual([]);
  });

  it("registers nothing when no provider is mounted, and renders as usual", () => {
    mockState.tasks = [makeTask({})];
    renderWithI18n(<IssueAgentHeaderChip issueId="issue-1" />);
    expect(screen.getByRole("button", { name: "Walt is working" })).toBeInTheDocument();
    expect(screen.queryByTestId("tip-anchor-dot")).not.toBeInTheDocument();
  });
});
