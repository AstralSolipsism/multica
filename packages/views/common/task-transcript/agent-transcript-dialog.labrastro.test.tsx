// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { api } from "@multica/core/api";
import { copyText } from "@multica/ui/lib/clipboard";
import type { AgentTask } from "@multica/core/types/agent";
import type { TaskMessagePayload } from "@multica/core/types/events";
import { useTranscriptViewStore } from "@multica/core/agents/stores";
import { renderWithI18n } from "../../test/i18n";
import { AgentTranscriptDialog } from "./agent-transcript-dialog";
import type { TimelineItem } from "./build-timeline";
import { resolveLabrastroToolCall } from "./labrastro-tool-call";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace" }));
vi.mock("./use-trace-issue-labels", () => ({ useTraceIssueLabels: () => (text: string) => text }));
vi.mock("@multica/core/api", () => ({
  api: { getAgent: vi.fn().mockResolvedValue(null), listRuntimes: vi.fn().mockResolvedValue([]) },
}));
vi.mock("@multica/core/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/permissions")>()),
  useCurrentMember: () => ({ userId: "user-1", role: "member", member: null, isLoading: false }),
}));
vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({ getActorName: () => "Unknown" }),
}));
vi.mock("@multica/ui/lib/clipboard", () => ({ copyText: vi.fn().mockResolvedValue(true) }));
vi.mock("react-virtuoso", () => ({
  Virtuoso: ({ data, itemContent, computeItemKey }: {
    data: TimelineItem[];
    itemContent: (index: number, item: TimelineItem) => ReactNode;
    computeItemKey: (index: number, item: TimelineItem) => number;
  }) => <div>{data.map((item, index) => <div key={computeItemKey(index, item)}>{itemContent(index, item)}</div>)}</div>,
}));
vi.mock("./context-receipt", () => ({ ContextReceiptButton: () => null }));
vi.mock("../actor-avatar", () => ({ ActorAvatar: () => <span /> }));
vi.mock("@multica/ui/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => open ? <>{children}</> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  SafeAreaLayer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@multica/ui/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => <button type="button" {...props}>{children}</button>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuCheckboxItem: ({ children, checked, onCheckedChange }: {
    children: ReactNode;
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => <button
    type="button"
    role="menuitemcheckbox"
    aria-checked={checked === true}
    onClick={() => onCheckedChange?.(checked !== true)}
  >{children}</button>,
  DropdownMenuItem: ({ children, onClick }: ButtonHTMLAttributes<HTMLButtonElement>) => <button type="button" onClick={onClick}>{children}</button>,
}));
vi.mock("../../rich-content", () => ({
  RichContent: ({ content }: { content: string }) => <div>{content}</div>,
}));

const baseTask: AgentTask = {
  id: "task-1", agent_id: "", runtime_id: "", issue_id: "issue-1", status: "completed",
  priority: 0, dispatched_at: null, started_at: "2026-06-08T08:00:00Z",
  completed_at: "2026-06-08T08:01:00Z", result: null, error: null, created_at: "2026-06-08T08:00:00Z",
  usage: [],
};
const liveTask: AgentTask = { ...baseTask, runtime_id: "runtime-1", status: "running", completed_at: null };
const items: TimelineItem[] = [{ seq: 1, type: "text", content: "Agent summary" }];

let queryClient: QueryClient;

function renderDialog(dialogItems: TimelineItem[] = items, options: {
  task?: AgentTask;
  isLive?: boolean;
  messages?: readonly TaskMessagePayload[];
} = {}) {
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <AgentTranscriptDialog
        open
        onOpenChange={vi.fn()}
        task={options.task ?? baseTask}
        items={dialogItems}
        steers={[]}
        messages={options.messages}
        agentName="Codex"
        isLive={options.isLive}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  cleanup();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(api.listRuntimes).mockResolvedValue([]);
  useTranscriptViewStore.setState({ sortDirection: "chronological", selectedFilterKeys: [] });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
});

describe("AgentTranscriptDialog thinking-level badge", () => {
  const tagged = (seq: number, level: string, step: number, extra: Record<string, unknown> = {}): TaskMessagePayload => ({
    task_id: "task-1", issue_id: "issue-1", seq, type: "thinking",
    metadata: { thinking: { level, mode: "adapt", step, ...extra } },
  });

  it("shows the current level next to the status chip while the run is live", () => {
    renderDialog([], { task: liveTask, isLive: true, messages: [tagged(1, "low", 1), tagged(2, "xhigh", 2)] });
    expect(screen.getByText("Running")).toBeInTheDocument();
    expect(screen.getByText("xhigh")).toBeInTheDocument();
  });

  it("switches to the run summary once the run has ended", () => {
    renderDialog([], { messages: [tagged(1, "low", 1), tagged(2, "xhigh", 2), tagged(3, "xhigh", 3, { fallback: "timeout" })] });
    expect(screen.getByText("Adapt · 3 steps · peak xhigh")).toBeInTheDocument();
    expect(screen.queryByText("xhigh")).not.toBeInTheDocument();
  });

  it("renders no badge for runs whose messages carry no metadata", () => {
    renderDialog(items, { messages: [{ task_id: "task-1", issue_id: "issue-1", seq: 1, type: "text", content: "hello" }] });
    expect(screen.queryByText(/Adapt ·/)).not.toBeInTheDocument();
  });

  it("renders no badge when the caller has no raw messages", () => {
    renderDialog(items);
    expect(screen.queryByText(/Adapt ·/)).not.toBeInTheDocument();
  });
});

describe("AgentTranscriptDialog Skill/MCP badges", () => {
  const badgeItems: TimelineItem[] = [
    { seq: 1, type: "tool_use", tool: "Skill", input: { skill: "ponytail" } },
    { seq: 2, type: "tool_use", tool: "call_mcp_tool", input: { ServerName: "docs", ToolName: "search" } },
    { seq: 3, type: "tool_result", tool: "call_mcp_tool", output: "found" },
  ];

  it("aligns step rows, target filters, and the inspector's original tool name", () => {
    renderDialog(badgeItems);
    expect(screen.getAllByText("Skill · ponytail").length).toBeGreaterThan(0);
    expect(screen.getAllByText("MCP · docs / search").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByTitle("Skill · ponytail"));
    const inspector = screen.getByRole("complementary");
    expect(within(inspector).getByText("Skill · ponytail")).toBeInTheDocument();
    expect(within(inspector).getByText("Skill", { exact: true })).toBeInTheDocument();
    fireEvent.click(within(inspector).getByRole("button", { name: "Close details" }));

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "MCP · docs / search" }));
    expect(useTranscriptViewStore.getState().selectedFilterKeys).toEqual([
      resolveLabrastroToolCall("call_mcp_tool", { ServerName: "docs", ToolName: "search" })!.identity,
    ]);
    expect(screen.queryByTitle("Skill · ponytail")).not.toBeInTheDocument();
    expect(screen.getByTitle("call_mcp_tool · docs")).toHaveTextContent("MCP · docs / search");
  });

  it("copies original tool names and complete evidence instead of badge labels", async () => {
    renderDialog(badgeItems);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy all" })); });
    const copied = vi.mocked(copyText).mock.calls[0]![0] as string;
    expect(copied).toContain("[Skill]");
    expect(copied).toContain('"skill": "ponytail"');
    expect(copied).toContain("[call_mcp_tool]");
    expect(copied).toContain('"ServerName": "docs"');
    expect(copied).toContain("found");
  });

  it("withholds structured inputs and tooltip summaries when details are hidden", () => {
    const { container } = renderDialog([
      {
        seq: 90,
        type: "tool_use",
        tool: "mcp__docs__search",
        input: { query: "private query" },
        detailsHidden: true,
      },
      {
        seq: 91,
        type: "tool_use",
        tool: "call_mcp_tool",
        input: { ServerName: "private_server", ToolName: "private_tool" },
        detailsHidden: true,
      },
    ]);
    expect(screen.getByTitle("mcp__docs__search")).toHaveTextContent("MCP · docs / search");
    expect(screen.getByTitle("call_mcp_tool")).toBeInTheDocument();
    expect(screen.queryByText("private query")).not.toBeInTheDocument();
    expect(screen.queryByText("MCP · private_server / private_tool")).not.toBeInTheDocument();
    expect(container.querySelectorAll('[data-labrastro-tool-call="mcp"]')).toHaveLength(1);
  });

  it("keeps recognized calls subject to hidden-details restrictions", () => {
    renderDialog([
      { seq: 1, type: "tool_use", tool: "mcp__docs__search", detailsHidden: true },
      { seq: 2, type: "tool_result", tool: "mcp__docs__search", output: "", detailsHidden: true },
    ]);
    const row = screen.getByTitle("mcp__docs__search");
    expect(row).toHaveTextContent("MCP · docs / search");
    expect(row).toHaveTextContent("Hidden");
    fireEvent.click(row);
    expect(screen.getByText("Tool input and output are hidden")).toBeInTheDocument();
    expect(screen.queryByText("Input")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy this step" })).not.toBeInTheDocument();
  });
});
