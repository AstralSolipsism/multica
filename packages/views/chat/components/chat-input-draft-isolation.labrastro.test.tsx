import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { I18nProvider } from "@multica/core/i18n/react";
import enCommon from "../../locales/en/common.json";
import enChat from "../../locales/en/chat.json";
import enEditor from "../../locales/en/editor.json";

const mockApiUploadFile = vi.hoisted(() => vi.fn());
vi.mock("@multica/core/api", () => ({ api: { uploadFile: mockApiUploadFile } }));

const editorState = vi.hoisted(() => ({
  isFocused: false,
  isDestroyed: false,
  markdown: "",
  uploadingNodes: [] as Array<{ attrs: { uploading?: boolean } }>,
}));
const editorInstance = vi.hoisted<{ current: unknown }>(() => ({ current: null }));
const mockEditorFocus = vi.hoisted(() => vi.fn());
const onCreateFired = vi.hoisted(() => ({ value: false }));
const transactionListeners = vi.hoisted(() => ({ current: [] as Array<() => void> }));
const latestEditorOptions = vi.hoisted<{
  current?: { onUpdate?: (args: { editor: unknown }) => void };
}>(() => ({}));
const mockSetContent = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
const capturedExtOptions = vi.hoisted<{
  current?: { onSubmitRef?: { current?: () => void } };
}>(() => ({}));
vi.mock("../../editor/extensions", () => ({
  createEditorExtensions: (options: { onSubmitRef?: { current?: () => void } }) => {
    capturedExtOptions.current = options;
    return [];
  },
}));
vi.mock("../../editor/extensions/file-upload", async () => ({
  ...(await vi.importActual<typeof import("../../editor/extensions/file-upload")>(
    "../../editor/extensions/file-upload",
  )),
  uploadAndInsertFile: async (
    _editor: unknown,
    file: File,
    handler: (f: File) => Promise<unknown>,
  ) => { await handler(file); },
}));
vi.mock("../../editor/utils/preprocess", () => ({
  preprocessMarkdown: (value: string) => value,
}));
vi.mock("../../editor/utils/repair-list-items", () => ({
  repairEmptyListItems: vi.fn(() => false),
}));
vi.mock("../../editor/bubble-menu", () => ({ EditorBubbleMenu: () => null }));
vi.mock("../../editor/attachment-download-context", () => ({
  AttachmentDownloadProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("../../editor/use-open-attachment-link", () => ({
  useOpenAttachmentLink: () => ({ resolve: () => undefined, open: () => false, modal: null }),
}));

vi.mock("@tiptap/react", () => ({
  useEditor: (options: {
    onCreate?: (args: { editor: unknown }) => void;
    onUpdate?: (args: { editor: unknown }) => void;
  }) => {
    latestEditorOptions.current = options;
    if (!editorInstance.current) {
      editorInstance.current = {
        get isFocused() { return editorState.isFocused; },
        get isDestroyed() { return editorState.isDestroyed; },
        commands: {
          focus: mockEditorFocus,
          blur: vi.fn(),
          clearContent: vi.fn(() => { editorState.markdown = ""; }),
          setContent: mockSetContent,
          setTextSelection: vi.fn(),
        },
        setEditable: vi.fn(),
        getMarkdown: () => editorState.markdown,
        on: (event: string, cb: () => void) => {
          if (event === "transaction") transactionListeners.current.push(cb);
        },
        off: (event: string, cb: () => void) => {
          if (event !== "transaction") return;
          transactionListeners.current = transactionListeners.current.filter((listener) => listener !== cb);
        },
        view: { dispatch: vi.fn() },
        state: {
          get tr() { return { __emptyTransaction: true }; },
          doc: {
            content: { size: 0 },
            descendants: (cb: (node: { attrs: { uploading?: boolean } }) => boolean | void) => {
              for (const node of editorState.uploadingNodes) {
                if (cb(node) === false) break;
              }
            },
          },
          selection: { empty: true, from: 0, to: 0 },
        },
      };
    }
    if (!onCreateFired.value) {
      onCreateFired.value = true;
      options?.onCreate?.({ editor: editorInstance.current });
    }
    return editorInstance.current;
  },
  EditorContent: ({ className }: { className?: string }) => (
    <div className={className} data-testid="editor-content" />
  ),
}));

vi.mock("@multica/core/chat", () => {
  const state = {
    activeSessionId: null as string | null,
    selectedAgentId: "agent-1",
    inputDrafts: {} as Record<string, string>,
    inputDraftAttachments: {} as Record<string, unknown[]>,
    setInputDraft: vi.fn((key: string, value: string) => { state.inputDrafts[key] = value; }),
    setInputDraftAttachments: vi.fn(),
    addInputDraftAttachment: vi.fn(),
    appendToInputDraft: vi.fn(),
    addInputDraftUpload: vi.fn((key: string, upload: { clientUploadId: string }) => {
      const existing = state.inputDraftAttachments[key] ?? [];
      state.inputDraftAttachments[key] = [...existing, upload];
    }),
    settleInputDraftUpload: vi.fn(),
    failInputDraftUpload: vi.fn(),
    removeInputDraftUpload: vi.fn(),
    clearInputDraft: vi.fn(),
  };
  return {
    DRAFT_NEW_SESSION: "__new__",
    useChatStore: Object.assign(
      (selector?: (s: typeof state) => unknown) => selector ? selector(state) : state,
      { getState: () => state },
    ),
  };
});

import { ChatInput } from "./chat-input";
import { useChatStore } from "@multica/core/chat";
import { ChatReplyActionsProvider } from "../chat-reply-actions-context";
import { useHtmlBlockHostActions } from "../../editor/html-block-host-actions";

const TEST_RESOURCES = { en: { common: enCommon, chat: enChat, editor: enEditor } };

function store() {
  return useChatStore.getState() as unknown as {
    activeSessionId: string | null;
    selectedAgentId: string;
    inputDrafts: Record<string, string>;
    inputDraftAttachments: Record<string, unknown[]>;
  };
}

function type(markdown: string) {
  editorState.markdown = markdown;
  act(() => {
    latestEditorOptions.current?.onUpdate?.({ editor: editorInstance.current });
  });
}

describe("chat reply draft fill", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    editorState.isFocused = true;
    editorState.isDestroyed = false;
    editorState.markdown = "";
    editorState.uploadingNodes = [];
    editorInstance.current = null;
    onCreateFired.value = false;
    latestEditorOptions.current = undefined;
    mockSetContent.mockClear();
    mockEditorFocus.mockClear();
    const state = store();
    state.activeSessionId = null;
    state.selectedAgentId = "agent-1";
    state.inputDrafts = {};
    state.inputDraftAttachments = {};
  });

  afterEach(() => vi.useRealTimers());

  it("replaces unflushed typing when a card fills the compose draft", () => {
    let fill: (() => void) | undefined;
    const onSend = vi.fn().mockResolvedValue(true);
    function FillProbe() {
      const actions = useHtmlBlockHostActions();
      fill = () => { actions?.fillComment?.("card answer"); };
      return null;
    }
    const conversation = () => (
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <ChatReplyActionsProvider handleSend={onSend}>
          <FillProbe />
          <ChatInput onSend={onSend} agentName="Multica" />
        </ChatReplyActionsProvider>
      </I18nProvider>
    );
    const { rerender } = render(conversation());
    type("unfinished local text");
    act(() => fill!());

    expect(store().inputDrafts["__new__"]).toBe("card answer");
    expect(mockSetContent).toHaveBeenCalledWith("card answer", {
      emitUpdate: false,
      contentType: "markdown",
    });
    expect(mockEditorFocus).toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();

    store().activeSessionId = "session-b";
    rerender(conversation());
    expect(store().inputDrafts["session-b"]).toBeUndefined();
    expect(store().inputDrafts["__new__"]).toBe("card answer");
  });
});
