import type { ReactElement } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import { createChatStore, registerChatStore, useChatStore } from "@multica/core/chat";
import { chatKeys } from "@multica/core/chat/queries";
import type { ChatMessage, TaskMessagePayload } from "@multica/core/types";
import { TooltipProvider } from "@multica/ui/components/ui/tooltip";
import {
  ChatInput,
  ChatMessageList,
  ChatReplyActionsProvider,
} from "@multica/views/chat";
import { RESOURCES } from "@multica/views/locales";
import { renderShanhaiEngineTelemetry } from "./engine-telemetry-view";

const shanhaiCss = readFileSync(
  resolve(process.cwd(), "src/renderer/src/shanhai/shanhai.css"),
  "utf8",
);

vi.mock("react-virtuoso", () => ({
  Virtuoso: ({
    data,
    itemContent,
    computeItemKey,
    components,
    context,
  }: {
    data: unknown[];
    itemContent: (index: number, item: unknown) => ReactElement;
    computeItemKey: (index: number, item: unknown) => string;
    components?: { Footer?: (props: { context?: unknown }) => ReactElement | null };
    context?: unknown;
  }) => {
    const Footer = components?.Footer;
    return (
      <div>
        {data.map((item, index) => (
          <div key={computeItemKey(index, item)}>{itemContent(index, item)}</div>
        ))}
        {Footer ? <Footer context={context} /> : null}
      </div>
    );
  },
}));

const TASK_ID = "6af44cbe-80ab-4dfe-b07d-bd3cfd588f4d";
const LIVE_TASK_ID = "6af44cbe-80ab-4dfe-b07d-bd3cfd588f4e";
const QUESTION = "追问 N5021：B相 117.2ms 熄弧后为何在 127.0ms 出现 2470A 重击穿脉冲？";
const MESSAGE: ChatMessage = {
  id: "message-n5021",
  chat_session_id: "session-1",
  role: "assistant",
  task_id: TASK_ID,
  created_at: "2026-12-10T00:00:00Z",
  attachments: [],
  content: `\`\`\`html title="电气逻辑拓扑视图 // N5021"
<div><svg viewBox="0 0 400 80"><g id="breaker" data-question="${QUESTION}"><text x="10" y="40">N5021 · B相重击穿</text></g></svg></div>
<script>document.getElementById("breaker").addEventListener("click",function(){parent.postMessage({__multicaHtmlBlock:1,type:"fill-comment",content:this.dataset.question},"*")})</script>
\`\`\``,
};

function engineMessages(): TaskMessagePayload[] {
  return [
    {
      task_id: TASK_ID,
      issue_id: "issue-1",
      seq: 1,
      type: "tool_use",
      tool: "run_command",
      input: { command: "python3 shanhai_query.py breaker-diag --project-root /kb/ProjectDC --record n5021" },
    },
    {
      task_id: TASK_ID,
      issue_id: "issue-1",
      seq: 2,
      type: "tool_result",
      tool: "run_command",
      output: '[SHANHAI-ENGINE:PROJECT-DC] {"action":"breaker-diag","targets":["n5021","500kV第二串N5021"],"sheets":[],"terminals":[],"summary":"B相重击穿"}\n{"off_ms":117.2,"pulse_ms":127.0,"primary_amp":2470}',
    },
  ];
}

function installDialogMock() {
  const prototype = HTMLDialogElement.prototype;
  const show = Object.getOwnPropertyDescriptor(prototype, "showModal");
  const close = Object.getOwnPropertyDescriptor(prototype, "close");
  Object.defineProperties(prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent(new Event("close"));
      },
    },
  });
  return () => {
    if (show) Object.defineProperty(prototype, "showModal", show);
    else delete (prototype as Partial<HTMLDialogElement>).showModal;
    if (close) Object.defineProperty(prototype, "close", close);
    else delete (prototype as Partial<HTMLDialogElement>).close;
  };
}

let restoreDialog: () => void;
beforeEach(() => {
  restoreDialog = installDialogMock();
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: true },
  });
  registerChatStore(createChatStore({ storage: window.localStorage }));
  useChatStore.setState({
    activeSessionId: "session-1",
    selectedAgentId: "agent-1",
    selectedProjectId: null,
    inputDrafts: {},
    inputDraftAttachments: {},
  });
});

afterEach(() => {
  restoreDialog();
  Reflect.deleteProperty(navigator, "userActivation");
});

function postFromFrame(frame: HTMLIFrameElement, content: string) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      data: { __multicaHtmlBlock: 1, type: "fill-comment", content },
    }));
  });
}

describe("Shanhai real chat surface integration", () => {
  it("fills the real composer from a fullscreen SVG node and replaces the streaming paw", async () => {
    const style = document.createElement("style");
    style.textContent = shanhaiCss;
    document.head.appendChild(style);
    const qc = new QueryClient();
    qc.setQueryData(chatKeys.taskMessages(TASK_ID), engineMessages());
    qc.setQueryData(chatKeys.taskMessages(LIVE_TASK_ID), []);
    const { container } = render(
      <TooltipProvider>
        <I18nProvider locale="en" resources={{ en: RESOURCES.en }}>
          <QueryClientProvider client={qc}>
            <ChatReplyActionsProvider handleSend={vi.fn(async () => true)}>
              <div className="shanhai-root">
                <div className="shanhai-scroll">
                  <ChatMessageList
                    messages={[MESSAGE]}
                    pendingTask={{ task_id: LIVE_TASK_ID, status: "running" }}
                    availability="online"
                    renderProcessTelemetry={renderShanhaiEngineTelemetry}
                  />
                </div>
                <section className="shanhai-console" aria-label="指令输入">
                  <ChatInput
                    onSend={vi.fn()}
                    uploadEnabled={false}
                    disabled={false}
                    agentArchived={false}
                    agentRuntimeRequired={false}
                    agentName="山海"
                    disableMentions
                    focusRequest={0}
                  />
                </section>
              </div>
            </ChatReplyActionsProvider>
          </QueryClientProvider>
        </I18nProvider>
      </TooltipProvider>,
    );
    try {
      expect(screen.getByText("断路器白盒机理 // PROJECT-DC")).toBeInTheDocument();
      expect(screen.getByText("VERIFIED")).toBeInTheDocument();
      const paw = container.querySelector<SVGSVGElement>(
        '[aria-live="polite"] > svg[viewBox="0 0 100 100"]',
      );
      expect(paw).not.toBeNull();
      expect(getComputedStyle(paw!).display).toBe("none");

      fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
      const dialog = screen.getByRole("dialog");
      const frame = dialog.querySelector("iframe")!;
      postFromFrame(frame, QUESTION);

      const composer = container.querySelector<HTMLElement>(
        '.shanhai-console [contenteditable="true"]',
      );
      await waitFor(() => expect(composer).toHaveTextContent(QUESTION));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(composer);
    } finally {
      style.remove();
    }
  });
});
