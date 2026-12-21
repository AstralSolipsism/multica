import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { api } from "@multica/core/api";
import { TooltipProvider } from "@multica/ui/components/ui/tooltip";
import type { AgentTask } from "@multica/core/types";
import type { TaskMessagePayload } from "@multica/core/types/events";
import { renderWithI18n } from "../../test/i18n";
import { InlineCommentRun } from "./inline-comment-run";

vi.mock("@multica/core/api", () => ({ api: {
  getIssue: vi.fn(), listTaskMessages: vi.fn(), cancelTask: vi.fn(), rerunIssue: vi.fn(), listTasksByIssue: vi.fn(),
}, dispatchReasonCode: vi.fn() }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace" }));
vi.mock("@multica/core/workspace/hooks", () => ({ useActorName: () => ({ getActorName: () => "Reviewer" }) }));
vi.mock("../../common/actor-avatar", () => ({ ActorAvatar: () => <span /> }));
vi.mock("../../editor", () => ({ ReadonlyContent: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock("../../common/task-transcript/agent-transcript-dialog", () => ({
  AgentTranscriptDialog: ({ contentState, isLive }: { contentState?: ReactNode; isLive?: boolean }) => <div role="dialog" data-live={isLive}>{contentState ?? "Full transcript"}</div>,
  StepBody: ({ item }: { item: { content?: string; output?: string } }) => <div data-testid="step-body">{item.content ?? item.output}</div>,
}));

const id = "4a2e8d1c-7f9b-4e2a-9c1d-123456789abc";
function task(overrides: Partial<AgentTask> = {}): AgentTask {
  return { id, agent_id: "agent", runtime_id: "runtime", issue_id: "issue", status: "running", priority: 0,
    created_at: "2026-09-07T00:00:00Z", started_at: "2026-09-07T00:00:00Z", dispatched_at: null,
    completed_at: null, result: null, error: null, ...overrides };
}
const messages: TaskMessagePayload[] = [
  { task_id: id, issue_id: "issue", seq: 1, type: "text", content: "Checking navigation." },
  { task_id: id, issue_id: "issue", seq: 2, type: "tool_use", tool: "exec_command", input: { command: "pnpm test" } },
];
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
function setup(initialTask: AgentTask) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = (current: AgentTask) => <TooltipProvider><QueryClientProvider client={client}>
    <InlineCommentRun run={{ task: current, commentId: "comment", hasReply: false }} presentation="inline" />
  </QueryClientProvider></TooltipProvider>;
  const rendered = renderWithI18n(view(initialTask));
  return { rerender: (current: AgentTask) => rendered.rerender(view(current)) };
}

describe("InlineCommentRun thinking-level badge", () => {
  const tagged = (seq: number, level: string, step: number, extra: Record<string, unknown> = {}): TaskMessagePayload => ({
    task_id: id,
    issue_id: "issue",
    seq,
    type: "thinking",
    metadata: { thinking: { level, mode: "adapt", step, ...extra } },
  });

  it("keeps a thinking-level badge presentational inside the activity disclosure", async () => {
    vi.mocked(api.listTaskMessages).mockResolvedValue([{
      task_id: id, issue_id: "issue", seq: 1, type: "thinking", content: "Checking the runtime",
      metadata: { thinking: { level: "high", mode: "fixed" } },
    }]);
    setup(task());
    const badge = await screen.findByText("high");
    const toggle = screen.getByRole("button", { name: /View activity/ });
    expect(toggle).toContainElement(badge);
    expect(toggle.querySelectorAll("[tabindex]")).toHaveLength(0);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  it("shows the current level next to the activity summary and keeps row expansion working", async () => {
    vi.mocked(api.listTaskMessages).mockResolvedValue([
      tagged(1, "low", 1),
      { task_id: id, issue_id: "issue", seq: 2, type: "tool_use", tool: "exec_command",
        input: { command: "pnpm test" }, metadata: { thinking: { level: "xhigh", mode: "adapt", step: 2 } } },
    ]);
    setup(task());
    const badge = await screen.findByText("xhigh");
    expect(screen.getByText("pnpm test")).toBeInTheDocument();
    expect(badge).toHaveTextContent("↑");
    const trigger = screen.getByRole("button", { name: /View activity/ });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(badge);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByRole("button", { name: "Open full log" })).toBeInTheDocument();
  });

  it("shows the fallback state as the default level", async () => {
    vi.mocked(api.listTaskMessages).mockResolvedValue([
      { task_id: id, issue_id: "issue", seq: 1, type: "thinking",
        metadata: { thinking: { level: "", mode: "adapt", fallback: "no_candidates" } } },
    ]);
    setup(task());
    expect(await screen.findByText("Default")).toBeInTheDocument();
  });

  it("renders no badge for streams without metadata", async () => {
    vi.mocked(api.listTaskMessages).mockResolvedValue(messages);
    setup(task());
    await screen.findByText("pnpm test");
    expect(document.querySelector('[data-slot="tooltip-trigger"][class*="font-mono"]')).toBeNull();
  });

  it("drops the badge once the run is no longer active", async () => {
    vi.mocked(api.listTaskMessages).mockResolvedValue([tagged(1, "xhigh", 1)]);
    const { rerender } = setup(task());
    await screen.findByText("xhigh");
    rerender(task({ status: "completed", completed_at: "2026-09-07T00:01:00Z" }));
    await waitFor(() => expect(screen.queryByText("xhigh")).not.toBeInTheDocument());
  });
});

describe("InlineCommentRun Skill/MCP badges", () => {
  it("shows compact targets in the activity summary and expanded steps", async () => {
    vi.mocked(api.listTaskMessages).mockResolvedValue([
      { task_id: id, issue_id: "issue", seq: 1, type: "tool_use", tool: "Skill", input: { skill: "ponytail" } },
      { task_id: id, issue_id: "issue", seq: 2, type: "tool_use", tool: "call_mcp_tool",
        input: { ServerName: "docs", ToolName: "search" } },
    ]);
    setup(task());
    expect(await screen.findByText("MCP · docs / search")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /View activity/ }));
    expect(await screen.findByText("Skill · ponytail")).toBeInTheDocument();
    expect(screen.getAllByText("MCP · docs / search").length).toBeGreaterThan(1);
    expect(screen.getByText("call_mcp_tool")).toBeInTheDocument();
    expect(screen.queryByText("Skill · ponytail · ponytail")).not.toBeInTheDocument();
  });

  it("does not reveal input or output for a recognized hidden MCP call", async () => {
    vi.mocked(api.listTaskMessages).mockResolvedValue([
      { task_id: id, issue_id: "issue", seq: 1, type: "tool_use", tool: "mcp__docs__search", details_hidden: true },
      { task_id: id, issue_id: "issue", seq: 2, type: "tool_result", tool: "mcp__docs__search", output: "", details_hidden: true },
    ]);
    setup(task());
    await screen.findByText("MCP · docs / search");
    fireEvent.click(screen.getByRole("button", { name: /View activity/ }));
    const hidden = await screen.findByText("Hidden");
    fireEvent.click(hidden.closest("summary")!, { detail: 0 });
    expect(await screen.findByText("Tool input and output are hidden")).toBeInTheDocument();
    expect(screen.queryByTestId("step-body")).not.toBeInTheDocument();
  });
});
