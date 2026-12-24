import { describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import { chatKeys } from "@multica/core/chat/queries";
import type { TaskMessagePayload } from "@multica/core/types";
import {
  chatListScroller,
  gestureSettles,
  setupChatListScrollDom,
} from "../../test/chat-list-scroll-harness";
import enChat from "../../locales/en/chat.json";
import { ChatMessageList } from "./chat-message-list";

// The async factory crosses Vitest's hoisted mock boundary before the shared harness initializes.
vi.mock("react-virtuoso", async () => {
  const { ChatListVirtuosoMock } = await import("../../test/chat-list-scroll-harness");
  return { Virtuoso: ChatListVirtuosoMock };
});
setupChatListScrollDom();

const TEST_RESOURCES = { en: { chat: enChat } };
const TASK_ID = "6af44cbe-80ab-4dfe-b07d-bd3cfd588f4d";

function taskMsg(seq: number, content: string): TaskMessagePayload {
  return { task_id: TASK_ID, seq, type: "text", content } as TaskMessagePayload;
}

function renderStreamingChat() {
  const qc = new QueryClient();
  qc.setQueryData(chatKeys.taskMessages(TASK_ID), [taskMsg(0, "Looking into it. ")]);
  const tree = (sendScrollNonce = 0) => (
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      <QueryClientProvider client={qc}>
        <ChatMessageList
          messages={[]}
          pendingTask={{ task_id: TASK_ID, status: "running" }}
          availability={undefined}
          sendScrollNonce={sendScrollNonce}
        />
      </QueryClientProvider>
    </I18nProvider>
  );
  const view = render(tree());
  const el = view.container.querySelector<HTMLElement>("[data-tab-scroll-root]");
  if (!el) throw new Error("chat list did not render a scroll container");
  return {
    scroll: chatListScroller(el),
    followsAtBottom: () =>
      view.container.querySelector("[data-follow-at-bottom]")?.getAttribute("data-follow-at-bottom"),
    renderSend: (nonce: number) => act(() => view.rerender(tree(nonce))),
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

describe("ChatMessageList Labrastro auto-scroll (OL-272)", () => {
  it("releases when a touch drag passes one line of displacement", () => {
    const { scroll, streamChunk, followsAtBottom } = renderStreamingChat();
    scroll.touchStart(100);
    scroll.touchMove(200, 100);
    streamChunk(1);
    expect(scroll.distanceFromBottom()).toBe(100);
    expect(followsAtBottom()).toBe("false");
    scroll.touchEnd();
  });

  it("releases on the first wheel notch while content is still settling", () => {
    const { scroll, streamChunk } = renderStreamingChat();
    scroll.readerScrollsUp(100);
    expect(scroll.distanceFromBottom()).toBe(100);
    expect(scroll.pinCalls()).toHaveLength(0);
    for (let seq = 1; seq <= 4; seq++) {
      streamChunk(seq);
      scroll.grow(180);
    }
    expect(scroll.distanceFromBottom()).toBe(100 + 4 * 180);
    expect(scroll.pinCalls()).toHaveLength(0);
  });

  it("re-engages after a short scrollbar drag back to the bottom", () => {
    const { scroll, streamChunk } = renderStreamingChat();
    scroll.scrollbarDrag([50, 100, 50, 0]);
    gestureSettles();
    streamChunk(1);
    scroll.grow(180);
    expect(scroll.distanceFromBottom()).toBe(0);
  });

  it("stays engaged when a long scrollbar drag re-enters the edge zone", () => {
    const { scroll, streamChunk } = renderStreamingChat();
    scroll.scrollbarDrag([100, 300, 500, 300, 110, 80, 30, 0]);
    gestureSettles();
    streamChunk(1);
    scroll.grow(180);
    expect(scroll.distanceFromBottom()).toBe(0);
  });

  it("resumes following when the reader sends from a scrolled-up position", () => {
    const { scroll, streamChunk, renderSend, followsAtBottom } = renderStreamingChat();
    scroll.readerScrollsUp(100);
    expect(followsAtBottom()).toBe("false");
    renderSend(1);
    expect(scroll.pinCalls()).toEqual([{ index: "LAST", align: "end" }]);
    expect(scroll.distanceFromBottom()).toBe(0);
    streamChunk(9);
    scroll.grow(180);
    expect(scroll.pinCalls()).toHaveLength(2);
    expect(scroll.distanceFromBottom()).toBe(0);

    // Acknowledgement of the same send must respect a new reading position.
    scroll.readerScrollsUp(100);
    renderSend(1);
    expect(scroll.distanceFromBottom()).toBe(100);
    expect(followsAtBottom()).toBe("false");
  });
});
