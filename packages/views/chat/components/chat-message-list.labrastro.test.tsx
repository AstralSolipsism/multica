import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { chatKeys } from "@multica/core/chat/queries";
import type { Attachment, ChatMessage, TaskMessagePayload } from "@multica/core/types";
import type { ReactElement, ReactNode } from "react";
import { renderWithI18n } from "../../test/i18n";
import { ChatMessageList } from "./chat-message-list";
import { HistoryProcessContent, useHistoryProcess } from "./labrastro-history-process";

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
  return {
    ...actual,
    api: {
      listTaskMessages: vi.fn(),
      getAttachmentTextContent: vi.fn(),
    },
  };
});

const TASK_ID = "6af44cbe-80ab-4dfe-b07d-bd3cfd588f4d";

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
    id: "historical",
    chat_session_id: "session-1",
    role: "assistant",
    content: "Saved answer",
    task_id: TASK_ID,
    created_at: "2026-09-17T00:00:00Z",
    ...overrides,
  };
}

function renderHistoryHook(qc: QueryClient, msg = historyMessage()) {
  return renderHook(() => useHistoryProcess(TASK_ID, msg), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    ),
  });
}

const htmlAttachment: Attachment = {
  id: "att-chat-html",
  workspace_id: "ws-1",
  issue_id: null,
  comment_id: null,
  chat_session_id: "session-1",
  chat_message_id: "historical",
  uploader_type: "agent",
  uploader_id: "agent-1",
  filename: "decision.html",
  url: "/uploads/decision.html",
  download_url: "/api/attachments/att-chat-html/download",
  markdown_url: "/api/attachments/att-chat-html/download",
  content_type: "text/html",
  size_bytes: 100,
  created_at: "2026-11-09T01:00:00Z",
};

describe("ChatMessageList entity HTML attachments", () => {
  it("resolves a src-backed HTML block from the message attachments", async () => {
    vi.mocked(api.getAttachmentTextContent).mockResolvedValue({
      text: "<h1>Chat attachment</h1>",
      originalContentType: "text/html",
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const msg: ChatMessage = {
      id: "historical",
      chat_session_id: "session-1",
      role: "assistant",
      content: '```html src="decision.html"\n<p>Inline fallback</p>\n```',
      task_id: null,
      attachments: [htmlAttachment],
      created_at: "2026-09-17T00:00:00Z",
    };
    renderWithI18n(
      <QueryClientProvider client={client}>
        <ChatMessageList messages={[msg]} pendingTask={null} availability="online" />
      </QueryClientProvider>,
    );

    const frame = await screen.findByTitle<HTMLIFrameElement>("HTML preview");
    expect(frame.getAttribute("srcdoc")).toContain("Chat attachment");
    expect(frame.getAttribute("srcdoc")).not.toContain("Inline fallback");
    expect(api.getAttachmentTextContent).toHaveBeenCalledExactlyOnceWith("att-chat-html");
  });
});

describe("ChatMessageList older-messages header (OL-272)", () => {
  function renderWithFetchState(isFetchingOlderMessages: boolean) {
    const qc = new QueryClient();
    return renderWithI18n(
      <QueryClientProvider client={qc}>
        <ChatMessageList
          messages={[{ ...historyMessage(), id: "m1", role: "user", task_id: null }]}
          pendingTask={undefined}
          availability="online"
          hasOlderMessages
          isFetchingOlderMessages={isFetchingOlderMessages}
        />
      </QueryClientProvider>,
    );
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
    renderWithI18n(
      <HistoryProcessContent historyProcess={result.current.historyProcess} itemCount={0}>
        {null}
      </HistoryProcessContent>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Loading execution process");
    await act(async () => {
      resolve(INITIAL_MESSAGES);
      await promise;
    });
    await waitFor(() => expect(result.current.taskMessages).toEqual(INITIAL_MESSAGES));
    act(() => result.current.historyProcess!.onOpenChange(false));
    act(() => result.current.historyProcess!.onOpenChange(true));
    expect(request).toHaveBeenCalledOnce();
    request.mockRestore();
  });

  it("does not insert a fold or remount the answer when another observer fills the cache", async () => {
    const request = vi.spyOn(api, "listTaskMessages").mockResolvedValue(INITIAL_MESSAGES);
    const qc = queryClient();
    const { container } = renderWithI18n(
      <QueryClientProvider client={qc}>
        <ChatMessageList messages={[historyMessage()]} pendingTask={null} availability="online" />
      </QueryClientProvider>,
    );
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
      renderWithI18n(
        <HistoryProcessContent historyProcess={result.current.historyProcess} itemCount={0}>
          {null}
        </HistoryProcessContent>,
      );
      expect(screen.getByText("No execution steps recorded.")).toBeInTheDocument();
      act(() => result.current.historyProcess!.onOpenChange(false));
      expect(result.current.processOpen).toBe(false);
      expect(request).toHaveBeenCalledOnce();
      request.mockRestore();
    },
  );

  it("allows retrying a failed transcript request without replacing the answer", async () => {
    const request = vi
      .spyOn(api, "listTaskMessages")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(INITIAL_MESSAGES);
    const { result } = renderHistoryHook(queryClient());
    act(() => result.current.historyProcess!.onOpenChange(true));
    await waitFor(() => expect(result.current.historyProcess?.failed).toBe(true));
    renderWithI18n(
      <HistoryProcessContent historyProcess={result.current.historyProcess} itemCount={0}>
        {null}
      </HistoryProcessContent>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Couldn’t load the process. Retry" }));
    await waitFor(() => expect(result.current.taskMessages).toEqual(INITIAL_MESSAGES));
    expect(request).toHaveBeenCalledTimes(2);
    request.mockRestore();
  });
});

describe("ChatMessageList Skill/MCP badges", () => {
  const badgeMessages = [
    taskMsg(0, "tool_use", { tool: "Skill", input: { skill: "ponytail" } }),
    taskMsg(1, "tool_use", {
      tool: "call_mcp_tool",
      input: { ServerName: "docs", ToolName: "search", Arguments: { query: "badges" } },
    }),
    taskMsg(2, "tool_use", {
      tool: "Read",
      input: { file_path: "/repo/.agents/skills/reviewer/SKILL.md" },
    }),
  ];

  it("aligns the streaming preview, icon dots, and expanded steps", async () => {
    const qc = new QueryClient();
    qc.setQueryData(chatKeys.taskMessages(TASK_ID), badgeMessages);
    renderWithI18n(
      <QueryClientProvider client={qc}>
        <ChatMessageList messages={[]} pendingTask={{ task_id: TASK_ID, status: "running" }} availability="online" />
      </QueryClientProvider>,
    );

    const trigger = (await screen.findByText("3 steps")).closest("button")!;
    expect(trigger.querySelector("[data-slot='process-badges'] .icon-book-open")).not.toBeNull();
    expect(trigger.querySelector("[data-slot='process-badges'] .icon-plug")).not.toBeNull();
    expect(trigger).toHaveTextContent("Skill · reviewer");

    fireEvent.click(trigger);
    expect(screen.getByText("Skill · ponytail")).toBeInTheDocument();
    expect(screen.getByText("MCP · docs / search")).toBeInTheDocument();
    expect(screen.getAllByText("Skill · reviewer")).toHaveLength(2);
    expect(screen.getByText("call_mcp_tool")).toHaveClass("sr-only");
  });

  it("renders badges when a persisted history fold is opened", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(chatKeys.taskMessages(TASK_ID), badgeMessages);
    renderWithI18n(
      <QueryClientProvider client={qc}>
        <ChatMessageList messages={[historyMessage()]} pendingTask={null} availability="online" />
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByText("Execution process"));
    expect(await screen.findByText("Skill · ponytail")).toBeInTheDocument();
    expect(screen.getByText("MCP · docs / search")).toBeInTheDocument();
    expect(screen.getByText("Skill · reviewer")).toBeInTheDocument();
  });
});
