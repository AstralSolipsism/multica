import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import type { Attachment, ChatMessage } from "@multica/core/types";
import type { ReactElement } from "react";
import { renderWithI18n } from "../../test/i18n";
import { ChatMessageList } from "./chat-message-list";

vi.mock("react-virtuoso", () => ({
  Virtuoso: ({ data, itemContent, computeItemKey }: {
    data: unknown[];
    itemContent: (i: number, item: unknown) => ReactElement;
    computeItemKey: (i: number, item: unknown) => string;
  }) => <>{data.map((item, i) => (
    <div key={computeItemKey(i, item)}>{itemContent(i, item)}</div>
  ))}</>,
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

const message: ChatMessage = {
  id: "historical",
  chat_session_id: "session-1",
  role: "assistant",
  content: '```html src="decision.html"\n<p>Inline fallback</p>\n```',
  task_id: null,
  attachments: [htmlAttachment],
  created_at: "2026-09-17T00:00:00Z",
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
    renderWithI18n(
      <QueryClientProvider client={client}>
        <ChatMessageList messages={[message]} pendingTask={null} availability="online" />
      </QueryClientProvider>,
    );

    const frame = await screen.findByTitle<HTMLIFrameElement>("HTML preview");
    expect(frame.getAttribute("srcdoc")).toContain("Chat attachment");
    expect(frame.getAttribute("srcdoc")).not.toContain("Inline fallback");
    expect(api.getAttachmentTextContent).toHaveBeenCalledExactlyOnceWith("att-chat-html");
  });
});
