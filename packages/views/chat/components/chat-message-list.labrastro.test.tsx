import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import { api } from "@multica/core/api";
import { chatKeys } from "@multica/core/chat/queries";
import { TooltipProvider } from "@multica/ui/components/ui/tooltip";
import type { ChatMessage, TaskMessagePayload } from "@multica/core/types";
import type { ReactElement } from "react";
import { getTestResources } from "../../test/i18n";
import { ChatMessageList } from "./chat-message-list";

const virtuosoProbe = vi.hoisted(() => ({ firstItemIndexLog: [] as number[] }));

vi.mock("react-virtuoso", () => ({
  Virtuoso: ({
    data,
    itemContent,
    computeItemKey,
    components,
    context,
    followOutput,
    firstItemIndex,
  }: {
    data: unknown[];
    itemContent: (i: number, item: unknown) => ReactElement;
    computeItemKey: (i: number, item: unknown) => string;
    components?: {
      Header?: (p: { context?: unknown }) => ReactElement | null;
      Footer?: (p: { context?: unknown }) => ReactElement | null;
    };
    context?: unknown;
    followOutput?: (atBottom: boolean) => "smooth" | "auto" | false;
    firstItemIndex?: number;
  }) => {
    virtuosoProbe.firstItemIndexLog.push(firstItemIndex ?? 0);
    const Header = components?.Header;
    const Footer = components?.Footer;
    return (
      <div
        data-follow-at-bottom={String(followOutput?.(true))}
        data-follow-away-from-bottom={String(followOutput?.(false))}
      >
        {Header ? <Header context={context} /> : null}
        {data.map((item, i) => (
          <div key={computeItemKey(i, item)} data-row-key={computeItemKey(i, item)}>
            {itemContent(i, item)}
          </div>
        ))}
        {Footer ? <Footer context={context} /> : null}
      </div>
    );
  },
}));

vi.mock("@multica/core/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/api")>();
  return { ...actual, api: { listTaskMessages: vi.fn() } };
});

const TEST_RESOURCES = getTestResources();
const TASK_ID = "6af44cbe-80ab-4dfe-b07d-bd3cfd588f4d";

function taskMsg(
  seq: number,
  type: TaskMessagePayload["type"],
  extra: Partial<TaskMessagePayload> = {},
): TaskMessagePayload {
  return { task_id: TASK_ID, seq, type, ...extra } as TaskMessagePayload;
}

const INITIAL_MESSAGES: TaskMessagePayload[] = [
  taskMsg(0, "text", { content: "Looking into it. " }),
  taskMsg(1, "tool_use", { tool: "Bash", input: { command: "go test ./..." } }),
  taskMsg(2, "tool_result", { output: "Bash result: ok" }),
];

function renderList(qc: QueryClient) {
  qc.setQueryData(chatKeys.taskMessages(TASK_ID), INITIAL_MESSAGES);
  return render(
    <TooltipProvider>
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <QueryClientProvider client={qc}>
          <ChatMessageList
            messages={[]}
            pendingTask={{ task_id: TASK_ID, status: "running" }}
            availability={undefined}
          />
        </QueryClientProvider>
      </I18nProvider>
    </TooltipProvider>,
  );
}

function sessionView(qc: QueryClient) {
  return function view(
    messages: Parameters<typeof ChatMessageList>[0]["messages"],
    pendingTask: Parameters<typeof ChatMessageList>[0]["pendingTask"],
  ) {
    return (
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <QueryClientProvider client={qc}>
          <ChatMessageList messages={messages} pendingTask={pendingTask} availability="online" />
        </QueryClientProvider>
      </I18nProvider>
    );
  };
}

function pushTaskMessage(qc: QueryClient, msg: TaskMessagePayload) {
  act(() => {
    qc.setQueryData<TaskMessagePayload[]>(chatKeys.taskMessages(TASK_ID), (old = []) => [...old, msg]);
  });
}

describe("Labrastro streaming process folds (OL-1527)", () => {
  it("keeps the full tool summary after an unnamed empty result and reveals it on truncation", async () => {
    const qc = new QueryClient();
    const tool = "mcp__company-knowledge-base__search_documents_with_filters";
    renderList(qc);
    pushTaskMessage(qc, taskMsg(3, "tool_use", { tool, input: { query: "release checklist" } }));
    pushTaskMessage(qc, taskMsg(4, "tool_result", { output: "" }));

    const fold = (await screen.findByText("4 steps")).closest("button")!;
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(fold).toHaveTextContent(new RegExp(`${tool}.*release checklist`));
    expect(fold).not.toHaveTextContent("Result");
    const label = fold.querySelector<HTMLElement>("span.truncate")!;
    label.style.overflowX = "hidden";
    Object.defineProperties(label, {
      scrollWidth: { value: 360 },
      clientWidth: { value: 120 },
    });
    await act(async () => { fold.focus(); });
    expect(fold).toHaveFocus();
    expect(document.querySelector("[data-slot='tooltip-content']")).toHaveTextContent(`${tool} · release checklist`);
  });

  it("lifts only the latest narration below the fold while a tool runs", async () => {
    const qc = new QueryClient();
    const early = "Let me check the workspace configuration first.";
    const latest = "Please approve the sample request, then I can continue.";
    qc.setQueryData(chatKeys.taskMessages(TASK_ID), [
      taskMsg(0, "tool_use", { tool: "Read", input: { path: "/tmp/x" } }),
      taskMsg(1, "text", { content: early }),
      taskMsg(2, "tool_use", { tool: "Bash", input: { command: "pnpm run build" } }),
      taskMsg(3, "text", { content: latest }),
      taskMsg(4, "tool_use", { tool: "Bash", input: { command: "pnpm run synthetic-check" } }),
    ]);
    render(sessionView(qc)([], { task_id: TASK_ID, status: "running" }));
    const fold = (await screen.findByText("4 steps")).closest("button")!;
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(fold).toHaveTextContent(/Bash.*pnpm run synthetic-check/);
    const narration = screen.getByText(latest);
    expect(fold.compareDocumentPosition(narration) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(early)).not.toBeInTheDocument();
    pushTaskMessage(qc, taskMsg(5, "text", { content: "All checks passed." }));
    expect(await screen.findByText("All checks passed.")).toBeInTheDocument();
    expect(screen.queryByText(latest)).not.toBeInTheDocument();
    fireEvent.click(await screen.findByText("5 steps"));
    expect(screen.getByText(early)).toBeInTheDocument();
    expect(screen.getByText(latest)).toBeInTheDocument();
  });
});

describe("ChatMessageList older-messages header (OL-272)", () => {
  const olderMessage = (id: string) => ({
    id,
    chat_session_id: "s1",
    role: "user" as const,
    content: `message ${id}`,
    task_id: null,
    created_at: new Date(0).toISOString(),
  });

  function renderWithFetchState(isFetchingOlderMessages: boolean) {
    return render(
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <QueryClientProvider client={new QueryClient()}>
          <ChatMessageList
            messages={[olderMessage("m1")]}
            pendingTask={undefined}
            availability="online"
            hasOlderMessages
            isFetchingOlderMessages={isFetchingOlderMessages}
          />
        </QueryClientProvider>
      </I18nProvider>,
    );
  }

  it("keeps the loading caption mounted at a constant height, toggling only visibility", () => {
    const idle = renderWithFetchState(false);
    const idleCaption = screen.getByText("Loading older messages...");
    expect(idleCaption).toHaveClass("invisible");
    idle.unmount();
    const fetching = renderWithFetchState(true);
    const fetchingCaption = screen.getByText("Loading older messages...");
    expect(fetchingCaption).not.toHaveClass("invisible");
    fetching.unmount();
  });
});

describe("ChatMessageList window anchor (OL-272)", () => {
  const BASE = 1_000_000;
  const message = (id: string) => ({
    id,
    chat_session_id: "s1",
    role: "user" as const,
    content: `message ${id}`,
    task_id: null,
    created_at: new Date(0).toISOString(),
  });

  function tree(messages: ChatMessage[]) {
    return (
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <QueryClientProvider client={new QueryClient()}>
          <ChatMessageList messages={messages} pendingTask={undefined} availability="online" />
        </QueryClientProvider>
      </I18nProvider>
    );
  }

  it("tracks firstItemIndex by row identity, not page arithmetic", () => {
    virtuosoProbe.firstItemIndexLog.length = 0;
    const view = render(tree([message("m1"), message("m2")]));
    expect(virtuosoProbe.firstItemIndexLog.at(-1)).toBe(BASE);
    view.rerender(tree([message("m0"), message("m1"), message("m2")]));
    expect(virtuosoProbe.firstItemIndexLog.at(-1)).toBe(BASE - 1);
    view.rerender(tree([message("m0"), message("m1"), message("m2"), message("m3")]));
    expect(virtuosoProbe.firstItemIndexLog.at(-1)).toBe(BASE - 1);
    view.rerender(tree([message("m1"), message("m2"), message("m3")]));
    expect(virtuosoProbe.firstItemIndexLog.at(-1)).toBe(BASE);
    view.unmount();
  });

  it("does not charge the hidden onboarding kickoff as a prepended row", () => {
    virtuosoProbe.firstItemIndexLog.length = 0;
    const view = render(tree([message("m1"), message("m2")]));
    expect(virtuosoProbe.firstItemIndexLog.at(-1)).toBe(BASE);
    view.rerender(tree([
      { ...message("kickoff"), message_kind: "onboarding_kickoff" },
      message("m0"),
      message("m1"),
      message("m2"),
    ]));
    expect(virtuosoProbe.firstItemIndexLog.at(-1)).toBe(BASE - 1);
    view.unmount();
  });
});

describe("history transcript loading (OL-1166)", () => {
  function history(qc: QueryClient, overrides = {}) {
    return render(
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <QueryClientProvider client={qc}>
          <ChatMessageList messages={[{
            id: "historical", chat_session_id: "session-1", role: "assistant",
            content: "Saved answer", task_id: TASK_ID, created_at: "2026-09-17T00:00:00Z",
            ...overrides,
          }]} pendingTask={null} availability="online" />
        </QueryClientProvider>
      </I18nProvider>,
    );
  }

  it("renders a stable closed fold without a request, then loads only on expand", async () => {
    const { promise, resolve } = Promise.withResolvers<TaskMessagePayload[]>();
    const request = vi.spyOn(api, "listTaskMessages").mockImplementation(() => promise);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    history(qc);
    const fold = screen.getByRole("button", { name: "Execution process" });
    const answer = screen.getByText("Saved answer");
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(fold);
    expect(await screen.findByRole("status")).toHaveTextContent("Loading execution process");
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => resolve(INITIAL_MESSAGES));
    expect(await screen.findByText("Bash")).toBeInTheDocument();
    expect(screen.getByText("Saved answer")).toBe(answer);
    fireEvent.click(fold);
    fireEvent.click(fold);
    expect(request).toHaveBeenCalledTimes(1);
    request.mockRestore();
  });

  it("does not insert a fold or remount the answer when another observer fills the cache", async () => {
    const request = vi.spyOn(api, "listTaskMessages").mockResolvedValue(INITIAL_MESSAGES);
    const qc = new QueryClient();
    const { container } = history(qc);
    const before = container.innerHTML;
    const answer = screen.getByText("Saved answer");
    act(() => qc.setQueryData(chatKeys.taskMessages(TASK_ID), INITIAL_MESSAGES));
    await waitFor(() => expect(qc.getQueryData(chatKeys.taskMessages(TASK_ID))).toEqual(INITIAL_MESSAGES));
    expect(container.innerHTML).toBe(before);
    expect(screen.getByText("Saved answer")).toBe(answer);
    expect(request).not.toHaveBeenCalled();
    request.mockRestore();
  });

  it.each([{}, { message_kind: "no_response", content: "" }, { failure_reason: "timeout" }])(
    "keeps empty histories reachable, including failed and no-response turns: %j",
    async (overrides) => {
      const request = vi.spyOn(api, "listTaskMessages").mockResolvedValue([]);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      history(qc, overrides);
      const fold = screen.getByRole("button", { name: "Execution process" });
      expect(request).not.toHaveBeenCalled();
      fireEvent.click(fold);
      expect(await screen.findByText("No execution steps recorded.")).toBeInTheDocument();
      fireEvent.click(fold);
      expect(fold).toBeInTheDocument();
      expect(fold).toHaveAttribute("aria-expanded", "false");
      request.mockRestore();
    },
  );

  it("allows retrying a failed transcript request without replacing the answer", async () => {
    const request = vi.spyOn(api, "listTaskMessages").mockRejectedValueOnce(new Error("offline")).mockResolvedValue(INITIAL_MESSAGES);
    history(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    fireEvent.click(screen.getByRole("button", { name: "Execution process" }));
    fireEvent.click(await screen.findByRole("button", { name: "Couldn’t load the process. Retry" }));
    expect(await screen.findByText("Bash")).toBeInTheDocument();
    expect(screen.getByText("Saved answer")).toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(2);
    request.mockRestore();
  });
});
