import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { I18nProvider } from "@multica/core/i18n/react";
import type { UploadResult } from "@multica/core/hooks/use-file-upload";
import type { DraftUpload } from "@multica/core/drafts";
import enCommon from "../../locales/en/common.json";
import enChat from "../../locales/en/chat.json";
import enEditor from "../../locales/en/editor.json";
import enIssues from "../../locales/en/issues.json";

const mockApiUploadFile = vi.hoisted(() => vi.fn());
vi.mock("@multica/core/api", () => ({ api: { uploadFile: mockApiUploadFile } }));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { info: vi.fn(), error: vi.fn(), success: vi.fn() }),
}));

const dropHandlers = vi.hoisted(() => ({ onDrop: null as null | ((files: File[]) => void) }));
const editorProps = vi.hoisted(() => ({ last: null as null | Record<string, unknown> }));

vi.mock("../../editor", async () => ({
  ...(await vi.importActual<typeof import("../../editor/use-upload-gate")>(
    "../../editor/use-upload-gate",
  )),
  ...(await vi.importActual<typeof import("../../editor/use-composer-submit")>(
    "../../editor/use-composer-submit",
  )),
  useFileDropZone: ({ onDrop }: { onDrop: (files: File[]) => void }) => {
    dropHandlers.onDrop = onDrop;
    return { isDragOver: false, dropZoneProps: { "data-testid": "drop-zone" } };
  },
  FileDropOverlay: () => null,
  ContentEditor: forwardRef(function MockContentEditor(
    props: {
      defaultValue?: string;
      value?: string;
      onUpdate?: (md: string) => void;
      placeholder?: string;
      onUploadFile?: (file: File, uploadId: string) => Promise<UploadResult | null>;
      onUploadingChange?: (uploading: boolean) => void;
    },
    ref: React.Ref<unknown>,
  ) {
    const { defaultValue, value, onUpdate, placeholder, onUploadFile, onUploadingChange } = props;
    editorProps.last = props as unknown as Record<string, unknown>;
    const valueRef = useRef(value ?? defaultValue ?? "");
    const uploadingRef = useRef(0);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    useEffect(() => {
      if (value !== undefined) valueRef.current = value;
    }, [value]);
    useImperativeHandle(ref, () => ({
      getMarkdown: () => valueRef.current,
      clearContent: () => {
        valueRef.current = "";
        // React's value tracker must see the same cleared document as the real editor.
        if (textareaRef.current) textareaRef.current.value = "";
      },
      blur: vi.fn(),
      focus: vi.fn(),
      uploadFile: async (file: File) => {
        uploadingRef.current += 1;
        if (uploadingRef.current === 1) onUploadingChange?.(true);
        try {
          const result = await onUploadFile?.(file, "mock-upload");
          if (result) {
            const url = result.markdownLink || result.link;
            valueRef.current = `${valueRef.current}![](${url})`.trim();
            onUpdate?.(valueRef.current);
          }
        } finally {
          uploadingRef.current = Math.max(0, uploadingRef.current - 1);
          if (uploadingRef.current === 0) onUploadingChange?.(false);
        }
      },
      hasActiveUploads: () => uploadingRef.current > 0,
      insertUploadPlaceholder: () => true,
      settleUploadPlaceholder: () => false,
      insertMarkdownAtEnd: () => true,
      flushPendingUpdate: () => null,
      adoptContent: (markdown: string) => { valueRef.current = markdown; },
    }));
    return (
      <textarea
        ref={textareaRef}
        data-testid="editor"
        defaultValue={value ?? defaultValue}
        placeholder={placeholder}
        onChange={(event) => {
          valueRef.current = event.target.value;
          onUpdate?.(event.target.value);
        }}
      />
    );
  }),
}));

vi.mock("@multica/core/chat", () => {
  const state = {
    activeSessionId: null as string | null,
    selectedAgentId: "agent-1",
    inputDrafts: {} as Record<string, string>,
    inputDraftAttachments: {} as Record<string, DraftUpload[]>,
    setInputDraft: vi.fn(),
    appendToInputDraft: vi.fn(),
    setInputDraftAttachments: vi.fn(),
    addInputDraftUpload: vi.fn(),
    settleInputDraftUpload: vi.fn(),
    failInputDraftUpload: vi.fn(),
    removeInputDraftUpload: vi.fn(),
    clearInputDraft: vi.fn(),
  };
  return {
    DRAFT_NEW_SESSION: "__draft_new__",
    useChatStore: Object.assign(
      (selector?: (s: typeof state) => unknown) => selector ? selector(state) : state,
      { getState: () => state },
    ),
  };
});

import { ChatInput } from "./chat-input";
import { useChatStore } from "@multica/core/chat";

const TEST_RESOURCES = { en: { common: enCommon, chat: enChat, editor: enEditor, issues: enIssues } };

beforeEach(() => {
  dropHandlers.onDrop = null;
  editorProps.last = null;
  const state = useChatStore.getState() as unknown as {
    activeSessionId: string | null;
    selectedAgentId: string;
    inputDrafts: Record<string, string>;
    inputDraftAttachments: Record<string, DraftUpload[]>;
    setInputDraft: ReturnType<typeof vi.fn>;
    appendToInputDraft: ReturnType<typeof vi.fn>;
    setInputDraftAttachments: ReturnType<typeof vi.fn>;
    clearInputDraft: ReturnType<typeof vi.fn>;
  };
  state.activeSessionId = null;
  state.selectedAgentId = "agent-1";
  state.inputDrafts = {};
  state.inputDraftAttachments = {};
  state.setInputDraft.mockReset();
  state.setInputDraft.mockImplementation((key: string, value: string) => {
    state.inputDrafts[key] = value;
  });
  state.appendToInputDraft.mockReset();
  state.appendToInputDraft.mockImplementation((key: string, markdown: string) => {
    const existing = state.inputDrafts[key] ?? "";
    state.inputDrafts[key] = existing.trim() ? `${existing.trimEnd()}\n\n${markdown}` : markdown;
  });
  state.setInputDraftAttachments.mockReset();
  state.setInputDraftAttachments.mockImplementation((key: string, uploads: DraftUpload[]) => {
    if (uploads.length > 0) state.inputDraftAttachments[key] = uploads;
    else delete state.inputDraftAttachments[key];
  });
  state.clearInputDraft.mockReset();
  state.clearInputDraft.mockImplementation((key: string) => {
    delete state.inputDrafts[key];
    delete state.inputDraftAttachments[key];
  });
});

function element(props: Partial<React.ComponentProps<typeof ChatInput>>) {
  return (
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      <ChatInput onSend={vi.fn()} uploadEnabled agentName="Multica" {...props} />
    </I18nProvider>
  );
}

function renderInput(props: Partial<React.ComponentProps<typeof ChatInput>> = {}) {
  const onSend = props.onSend ?? vi.fn();
  const view = render(element({ onSend, ...props }));
  return { onSend, ...view };
}

async function submit() {
  await act(async () => {
    await (editorProps.last?.onSubmit as () => Promise<void>)();
  });
}

describe("chat send identity", () => {
  it("reuses failed submissions and retires the id after success or edited input", async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    renderInput({ onSend });
    const editor = screen.getByTestId("editor");
    fireEvent.change(editor, { target: { value: "hello" } });
    await submit();
    const first = onSend.mock.calls[0]![4];
    expect(first.submissionId).toMatch(/^[0-9a-f-]{36}$/);
    await submit();
    expect(onSend.mock.calls[1]![4]).toBe(first);

    fireEvent.change(editor, { target: { value: "changed" } });
    fireEvent.change(editor, { target: { value: "hello" } });
    onSend.mockResolvedValue(true);
    await submit();
    const edited = onSend.mock.calls[2]![4];
    expect(edited.submissionId).not.toBe(first.submissionId);
    fireEvent.change(editor, { target: { value: "hello" } });
    await submit();
    expect(onSend).toHaveBeenCalledTimes(4);
    expect(onSend.mock.calls[3]![4].submissionId).not.toBe(edited.submissionId);
  });
});

describe("chat send identity with page context", () => {
  const pageA = {
    id: "issue-1", label: "MUL-1", description: "Fix [the] cache", type: "issue" as const, group: "current" as const,
  };
  const pageB = {
    id: "issue-2", label: "MUL-2", description: "Second page", type: "issue" as const, group: "current" as const,
  };
  const editor = () => screen.getByTestId("editor");

  beforeEach(() => {
    useChatStore.getState().activeSessionId = "session-1";
  });

  it("reuses the id when the full payload is unchanged across a lost response", async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    renderInput({ onSend, pageContext: pageA });
    fireEvent.keyDown(editor(), { key: "Tab" });
    fireEvent.change(editor(), { target: { value: "same question" } });
    await submit();
    await submit();
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[1]![0]).toBe("[MUL-1](mention://issue/issue-1)\n\nsame question");
    expect(onSend.mock.calls[1]![4]).toBe(onSend.mock.calls[0]![4]);
  });

  it("mints a fresh id when the page context is removed before the retry", async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    renderInput({ onSend, pageContext: pageA });
    fireEvent.keyDown(editor(), { key: "Tab" });
    fireEvent.change(editor(), { target: { value: "why now?" } });
    await submit();
    fireEvent.keyDown(editor(), { key: "Tab" });
    await submit();
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[1]![0]).toBe("why now?");
    expect(onSend.mock.calls[1]![4]!.submissionId).not.toBe(onSend.mock.calls[0]![4]!.submissionId);
  });

  it("mints a fresh id when a page context is added before the retry", async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    renderInput({ onSend, pageContext: pageA });
    fireEvent.change(editor(), { target: { value: "why now?" } });
    await submit();
    fireEvent.keyDown(editor(), { key: "Tab" });
    await submit();
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[1]![0]).toBe("[MUL-1](mention://issue/issue-1)\n\nwhy now?");
    expect(onSend.mock.calls[1]![4]!.submissionId).not.toBe(onSend.mock.calls[0]![4]!.submissionId);
  });

  it("mints a fresh id when a page context is swapped before the retry", async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    const view = render(element({ onSend, pageContext: pageA }));
    fireEvent.keyDown(editor(), { key: "Tab" });
    fireEvent.change(editor(), { target: { value: "why now?" } });
    await submit();
    view.rerender(element({ onSend, pageContext: pageB }));
    fireEvent.keyDown(editor(), { key: "Tab" });
    await submit();
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[1]![0]).toBe("[MUL-2](mention://issue/issue-2)\n\nwhy now?");
    expect(onSend.mock.calls[1]![4]!.submissionId).not.toBe(onSend.mock.calls[0]![4]!.submissionId);
  });
});
