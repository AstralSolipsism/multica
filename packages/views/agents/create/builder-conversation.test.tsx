import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { chatKeys } from "@multica/core/chat/queries";
import type { ChatMessage, TaskMessagePayload } from "@multica/core/types";
import {
  chatListScroller,
  setupChatListScrollDom,
} from "../../test/chat-list-scroll-harness";
import { renderWithI18n } from "../../test/i18n";
import { BuilderConversation } from "./builder-conversation";

// The studio's preview conversation shares ChatMessageList and ChatInput.
// This suite covers the builder's send forwarding without coupling it to
// ChatMessageList's internal live-end follow behavior.

vi.mock("react-virtuoso", async () => {
  const { ChatListVirtuosoMock } = await import(
    "../../test/chat-list-scroll-harness"
  );
  return { Virtuoso: ChatListVirtuosoMock };
});

// A single Send button stands in for the composer.
vi.mock("../../chat/components/chat-input", () => ({
  ChatInput: ({
    onSend,
  }: {
    onSend: (
      content: string,
      attachmentIds: string[] | undefined,
      commitInput: () => void,
      draftAttachments: never[],
    ) => unknown;
  }) => (
    <button
      type="button"
      onClick={() => void onSend("hello", undefined, () => {}, [])}
    >
      Send
    </button>
  ),
}));

setupChatListScrollDom();
afterEach(cleanup);

const SESSION_ID = "session-1";
const TASK_ID = "6af44cbe-80ab-4dfe-b07d-bd3cfd588f4d";

function taskMsg(seq: number, content: string): TaskMessagePayload {
  return { task_id: TASK_ID, seq, type: "text", content } as TaskMessagePayload;
}

function userMessage(content: string): ChatMessage {
  return {
    id: "m-1",
    chat_session_id: SESSION_ID,
    role: "user",
    content,
    task_id: null,
    created_at: "2026-10-22T00:00:00Z",
  } as ChatMessage;
}

function renderBuilderConversation(onSend: (content: string, commitInput?: () => void) => Promise<boolean>) {
  const qc = new QueryClient();
  qc.setQueryData(chatKeys.taskMessages(TASK_ID), [taskMsg(0, "Looking into it. ")]);

  const view = renderWithI18n(
    <QueryClientProvider client={qc}>
      <BuilderConversation
        sessionId={SESSION_ID}
        messages={[userMessage("Draft a polite agent")]}
        loading={false}
        pendingTask={{ task_id: TASK_ID, status: "running" }}
        runtimeOnline
        onSend={onSend}
        onStop={() => {}}
        restoreDraftRequest={null}
        onRestoreDraftApplied={() => {}}
        error={null}
      />
    </QueryClientProvider>,
  );

  const el = view.container.querySelector<HTMLElement>("[data-tab-scroll-root]");
  if (!el) throw new Error("builder conversation did not render a scroll container");

  return {
    qc,
    view,
    scroll: chatListScroller(el),
    followsAtBottom: () =>
      view.container
        .querySelector("[data-follow-at-bottom]")
        ?.getAttribute("data-follow-at-bottom"),
    streamChunk: (seq: number) => {
      act(() => {
        qc.setQueryData<TaskMessagePayload[]>(
          chatKeys.taskMessages(TASK_ID),
          (old = []) => [...old, taskMsg(seq, `chunk ${seq} `)],
        );
      });
    },
  };
}

describe("BuilderConversation send wiring", () => {
  it("forwards the composer content and commit callback to the owner", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    renderBuilderConversation(onSend);

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith("hello", expect.any(Function));
    await act(async () => {
      await onSend.mock.results[0]!.value;
    });
  });
});
