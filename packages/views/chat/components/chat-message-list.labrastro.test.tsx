import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { chatKeys } from "@multica/core/chat/queries";
import { TooltipProvider } from "@multica/ui/components/ui/tooltip";
import { Collapsible } from "@multica/ui/components/ui/collapsible";
import type { ChatMessage, TaskMessagePayload } from "@multica/core/types";
import type { ChatTimelineItem } from "@multica/core/chat";
import type { ReactElement, ReactNode } from "react";
import { renderWithI18n } from "../../test/i18n";
import { ChatMessageList } from "./chat-message-list";
import {
  ProcessFoldContent,
  ProcessFoldTrigger,
  splitStreamingNarration,
  useHistoryProcess,
} from "./labrastro-process-fold";
import {
  advanceChatMessageWindowAnchor,
  CHAT_MESSAGE_WINDOW_BASE_INDEX,
} from "./chat-message-window";

vi.mock("react-virtuoso", () => ({
  Virtuoso: ({ data, itemContent, computeItemKey, components, context }: {
    data: unknown[];
    itemContent: (i: number, item: unknown) => ReactElement;
    computeItemKey: (i: number, item: unknown) => string;
    components?: { Header?: (p: { context?: unknown }) => ReactElement | null };
    context?: unknown;
  }) => {
    const Header = components?.Header;
    return <>{Header ? <Header context={context} /> : null}{data.map((item, i) => (
      <div key={computeItemKey(i, item)}>{itemContent(i, item)}</div>
    ))}</>;
  },
}));

vi.mock("@multica/core/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/api")>();
  return { ...actual, api: { listTaskMessages: vi.fn() } };
});

const TASK_ID = "6af44cbe-80ab-4dfe-b07d-bd3cfd588f4d";
const BASE = CHAT_MESSAGE_WINDOW_BASE_INDEX;

function taskMsg(
  seq: number,
  type: TaskMessagePayload["type"],
  extra: Partial<TaskMessagePayload> = {},
): TaskMessagePayload {
  return { task_id: TASK_ID, seq, type, ...extra } as TaskMessagePayload;
}

const INITIAL_MESSAGES = [
  taskMsg(0, "text", { content: "Looking into it. " }),
  taskMsg(1, "tool_use", { tool: "Bash", input: { command: "go test ./..." } }),
  taskMsg(2, "tool_result", { output: "Bash result: ok" }),
];

function historyMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "historical", chat_session_id: "session-1", role: "assistant",
    content: "Saved answer", task_id: TASK_ID, created_at: "2026-09-17T00:00:00Z",
    ...overrides,
  };
}

function renderHistoryHook(qc: QueryClient, message = historyMessage()) {
  return renderHook(() => useHistoryProcess(TASK_ID, message), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    ),
  });
}

describe("Labrastro streaming process folds (OL-1527)", () => {
  it("keeps the full tool summary after an unnamed empty result and reveals it on truncation", async () => {
    const tool = "mcp__company-knowledge-base__search_documents_with_filters";
    const items = [
      { seq: 1, type: "tool_use", tool, input: { query: "release checklist" } },
      { seq: 2, type: "tool_result", output: "" },
    ] as ChatTimelineItem[];
    renderWithI18n(<TooltipProvider><Collapsible open={false}>
      <ProcessFoldTrigger items={items} isStreaming stepCount={2} open={false} />
    </Collapsible></TooltipProvider>);

    const fold = screen.getByRole("button", { name: /2 steps/ });
    expect(fold).toHaveTextContent(new RegExp(`${tool}.*release checklist`));
    expect(fold).not.toHaveTextContent("Result");
    const label = fold.querySelector<HTMLElement>("span.truncate")!;
    label.style.overflowX = "hidden";
    Object.defineProperties(label, { scrollWidth: { value: 360 }, clientWidth: { value: 120 } });
    await act(async () => { fold.focus(); });
    expect(document.querySelector("[data-slot='tooltip-content']")).toHaveTextContent(`${tool} · release checklist`);
  });

  it("lifts only the latest narration while a tool runs, never over a trailing answer", () => {
    const early = "Let me check the workspace configuration first.";
    const latest = "Please approve the sample request, then I can continue.";
    const items = [
      { seq: 0, type: "tool_use", tool: "Read", input: { path: "/tmp/x" } },
      { seq: 1, type: "text", content: early },
      { seq: 2, type: "tool_use", tool: "Bash", input: { command: "pnpm run build" } },
      { seq: 3, type: "text", content: latest },
      { seq: 4, type: "tool_use", tool: "Bash", input: { command: "pnpm run synthetic-check" } },
    ] as ChatTimelineItem[];
    const { fold, narration } = splitStreamingNarration(items, true, 0);
    expect(narration.map((item) => item.content)).toEqual([latest]);
    expect(fold.filter((item) => item.type === "text").map((item) => item.content)).toEqual([early]);
    expect(fold.at(-1)).toBe(items[4]);

    const withAnswer = splitStreamingNarration(items, true, 1);
    expect(withAnswer.fold).toBe(items);
    expect(withAnswer.narration).toEqual([]);
  });
});

describe("ChatMessageList older-messages header (OL-272)", () => {
  function renderWithFetchState(isFetchingOlderMessages: boolean) {
    const qc = new QueryClient();
    return renderWithI18n(<QueryClientProvider client={qc}>
      <ChatMessageList
        messages={[{ ...historyMessage(), id: "m1", role: "user", task_id: null }]}
        pendingTask={undefined}
        availability="online"
        hasOlderMessages
        isFetchingOlderMessages={isFetchingOlderMessages}
      />
    </QueryClientProvider>);
  }

  it("keeps the loading caption mounted at a constant height, toggling only visibility", () => {
    const idle = renderWithFetchState(false);
    expect(screen.getByText("Loading older messages...")).toHaveClass("invisible");
    idle.unmount();
    const fetching = renderWithFetchState(true);
    expect(screen.getByText("Loading older messages...")).not.toHaveClass("invisible");
    fetching.unmount();
  });
});

describe("ChatMessageList window anchor (OL-272)", () => {
  it("tracks firstItemIndex by row identity, not page arithmetic", () => {
    let anchor = advanceChatMessageWindowAnchor({ keys: [], firstItemIndex: BASE }, ["m1", "m2"]);
    expect(anchor.firstItemIndex).toBe(BASE);
    anchor = advanceChatMessageWindowAnchor(anchor, ["m0", "m1", "m2"]);
    expect(anchor.firstItemIndex).toBe(BASE - 1);
    anchor = advanceChatMessageWindowAnchor(anchor, ["m0", "m1", "m2", "m3"]);
    expect(anchor.firstItemIndex).toBe(BASE - 1);
    anchor = advanceChatMessageWindowAnchor(anchor, ["m1", "m2", "m3"]);
    expect(anchor.firstItemIndex).toBe(BASE);
  });

  it("does not charge the hidden onboarding kickoff as a prepended row", () => {
    const initial = advanceChatMessageWindowAnchor({ keys: [], firstItemIndex: BASE }, ["m1", "m2"]);
    // The host filters the kickoff before producing these rendered row keys.
    const prepended = advanceChatMessageWindowAnchor(initial, ["m0", "m1", "m2"]);
    expect(prepended.firstItemIndex).toBe(BASE - 1);
  });
});

describe("history transcript loading (OL-1166)", () => {
  const queryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

  it("renders a stable closed fold without a request, then loads only on expand", async () => {
    const { promise, resolve } = Promise.withResolvers<TaskMessagePayload[]>();
    const request = vi.spyOn(api, "listTaskMessages").mockImplementation(() => promise);
    const { result } = renderHistoryHook(queryClient());
    expect(result.current.historyProcess).toBeDefined();
    expect(request).not.toHaveBeenCalled();

    act(() => result.current.historyProcess!.onOpenChange(true));
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    renderWithI18n(<Collapsible open><ProcessFoldContent historyProcess={result.current.historyProcess} itemCount={0}>{null}</ProcessFoldContent></Collapsible>);
    expect(screen.getByRole("status")).toHaveTextContent("Loading execution process");
    await act(async () => { resolve(INITIAL_MESSAGES); await promise; });
    await waitFor(() => expect(result.current.taskMessages).toEqual(INITIAL_MESSAGES));
    act(() => result.current.historyProcess!.onOpenChange(false));
    act(() => result.current.historyProcess!.onOpenChange(true));
    expect(request).toHaveBeenCalledOnce();
    request.mockRestore();
  });

  it("loads a persisted transcript immediately when surface telemetry needs it", async () => {
    const request = vi.spyOn(api, "listTaskMessages").mockResolvedValue(INITIAL_MESSAGES);
    const qc = queryClient();
    const { result } = renderHook(() => useHistoryProcess(TASK_ID, historyMessage(), true), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });
    await waitFor(() => expect(result.current.taskMessages).toEqual(INITIAL_MESSAGES));
    expect(result.current.processOpen).toBe(false);
    expect(request).toHaveBeenCalledOnce();
    request.mockRestore();
  });

  it("does not insert a fold or remount the answer when another observer fills the cache", async () => {
    const request = vi.spyOn(api, "listTaskMessages").mockResolvedValue(INITIAL_MESSAGES);
    const qc = queryClient();
    const { container } = renderWithI18n(<QueryClientProvider client={qc}>
      <ChatMessageList messages={[historyMessage()]} pendingTask={null} availability="online" />
    </QueryClientProvider>);
    const before = container.innerHTML;
    const answer = screen.getByText("Saved answer");
    act(() => qc.setQueryData(chatKeys.taskMessages(TASK_ID), INITIAL_MESSAGES));
    await waitFor(() => expect(qc.getQueryData(chatKeys.taskMessages(TASK_ID))).toEqual(INITIAL_MESSAGES));
    expect(container.innerHTML).toBe(before);
    expect(screen.getByText("Saved answer")).toBe(answer);
    expect(request).not.toHaveBeenCalled();
    request.mockRestore();
  });

  it.each([{}, { content: "" }, { failure_reason: "timeout" }])(
    "keeps empty histories reachable, including failed and no-response turns: %j",
    async (overrides) => {
      const request = vi.spyOn(api, "listTaskMessages").mockResolvedValue([]);
      const { result } = renderHistoryHook(queryClient(), historyMessage(overrides));
      expect(result.current.historyProcess).toBeDefined();
      act(() => result.current.historyProcess!.onOpenChange(true));
      await waitFor(() => expect(result.current.taskMessages).toEqual([]));
      renderWithI18n(<Collapsible open><ProcessFoldContent historyProcess={result.current.historyProcess} itemCount={0}>{null}</ProcessFoldContent></Collapsible>);
      expect(screen.getByText("No execution steps recorded.")).toBeInTheDocument();
      act(() => result.current.historyProcess!.onOpenChange(false));
      expect(result.current.processOpen).toBe(false);
      expect(request).toHaveBeenCalledOnce();
      request.mockRestore();
    },
  );

  it("allows retrying a failed transcript request without replacing the answer", async () => {
    const request = vi.spyOn(api, "listTaskMessages").mockRejectedValueOnce(new Error("offline")).mockResolvedValue(INITIAL_MESSAGES);
    const { result } = renderHistoryHook(queryClient());
    act(() => result.current.historyProcess!.onOpenChange(true));
    await waitFor(() => expect(result.current.historyProcess?.failed).toBe(true));
    renderWithI18n(<Collapsible open><ProcessFoldContent historyProcess={result.current.historyProcess} itemCount={0}>{null}</ProcessFoldContent></Collapsible>);
    fireEvent.click(screen.getByRole("button", { name: "Couldn’t load the process. Retry" }));
    await waitFor(() => expect(result.current.taskMessages).toEqual(INITIAL_MESSAGES));
    expect(request).toHaveBeenCalledTimes(2);
    request.mockRestore();
  });
});
