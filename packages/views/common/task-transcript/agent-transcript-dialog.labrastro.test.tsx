// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { api } from "@multica/core/api";
import type { AgentTask } from "@multica/core/types/agent";
import type { TaskMessagePayload } from "@multica/core/types/events";
import { useTranscriptViewStore } from "@multica/core/agents/stores";
import { renderWithI18n } from "../../test/i18n";
import { AgentTranscriptDialog } from "./agent-transcript-dialog";
import type { TimelineItem } from "./build-timeline";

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
  DropdownMenuCheckboxItem: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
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
