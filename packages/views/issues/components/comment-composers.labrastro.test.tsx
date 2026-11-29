import { createRef, forwardRef, useEffect, useImperativeHandle, useRef, useState, type ComponentProps, type ReactNode, type Ref } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { UploadResult } from "@multica/core/hooks/use-file-upload";
import type { AgentSkillSummary } from "@multica/core/types";
import type { Editor } from "@tiptap/core";
import { useCommentComposerStore, useCommentDraftStore } from "@multica/core/issues/stores";
import { issueKeys } from "@multica/core/issues/queries";
import { workspaceKeys } from "@multica/core/workspace/queries";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { renderWithI18n } from "../../test/i18n";
import { CommentInput, type CommentInputRef } from "./comment-input";
import { ReplyInput } from "./reply-input";

/** Shape of ContentEditor's `quickActionMenu` prop, as the composers pass it. */
type QuickActionMenuProp = {
  getQuickActions?: () => { id: string; name: string; description?: string }[];
  getQuickActionContent?: (quickActionId: string) => string;
  getSkills?: (editor: Editor) => AgentSkillSummary[];
};

vi.mock("@multica/core/auth", () => ({
  useAuthStore: { getState: () => ({ user: { id: "user-1" } }) },
}));

// Uploads now flow through the module-level coordinator, which calls
// `api.uploadFile(file, ctx, signal)` (MUL-5181). Tests drive uploads by
// mocking that call directly rather than the old `uploadWithToast` hook.
const apiUploadFile = vi.hoisted(() => vi.fn());
const apiListWorkspaces = vi.hoisted(() => vi.fn());
const apiListQuickActions = vi.hoisted(() => vi.fn());
const apiGetIssue = vi.hoisted(() => vi.fn());
const apiListAgents = vi.hoisted(() => vi.fn());
const apiListSquads = vi.hoisted(() => vi.fn());
const apiListMembers = vi.hoisted(() => vi.fn());
const apiPreviewCommentTriggers = vi.hoisted(() => vi.fn());
const apiListTasksByIssue = vi.hoisted(() => vi.fn());
const apiCancelTask = vi.hoisted(() => vi.fn());
const uploadWithToast = vi.hoisted(() => vi.fn());
const editorDefaultValues = vi.hoisted(() => ({
  values: [] as Array<string | undefined>,
}));
// The `/` quick-action menu is wired through a ContentEditor prop, so the mock
// editor records it — that prop being absent is exactly the MUL-5588 bug.
const editorQuickActionMenu = vi.hoisted(() => ({
  last: undefined as QuickActionMenuProp | undefined,
}));
// Observability + failure control for the write-back insert path (MUL-5181):
// `insertMarkdownAtEnd` returns false while the (simulated) Tiptap instance
// doesn't exist yet, exactly like the real handle.
// Post-send caret policy: both the top-level composer and a thread reply blur,
// so the page's keyboard shortcuts work again straight after a send.
const focusCalls = vi.hoisted(() => ({ focused: 0, blurred: 0 }));
const focusAtCoordsSpy = vi.hoisted(() => vi.fn());
const insertMarkdownSpy = vi.hoisted(() => vi.fn());
const insertPlaceholderSpy = vi.hoisted(() => vi.fn());
const insertMarkdownBehavior = vi.hoisted(() => ({ succeed: true }));
// Lets a test drop the editor's uploading placeholder out of the document
// (Cmd+Z after a paste) without settling the upload behind it.
const editorUploadSignal = vi.hoisted(
  () => ({ notify: undefined as ((uploading: boolean) => void) | undefined }),
);

// The real handle mints an id when it inserts the placeholder and hands it to
// the uploader, which adopts it as the draft `clientUploadId`. Mocks must do
// the same or the two records drift apart only in tests.
let mockUploadIdSeq = 0;

vi.mock("@multica/core/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/permissions")>()),
  useIsGuest: () => false,
}));
vi.mock("@multica/core/api", () => ({
  api: {
    getBaseUrl: () => "https://api.example.test",
    uploadFile: apiUploadFile,
    listWorkspaces: apiListWorkspaces,
    listQuickActions: apiListQuickActions,
    getIssue: apiGetIssue,
    listAgents: apiListAgents,
    listSquads: apiListSquads,
    listMembers: apiListMembers,
    previewCommentTriggers: apiPreviewCommentTriggers,
    listTasksByIssue: apiListTasksByIssue,
    cancelTask: apiCancelTask,
  },
}));

vi.mock("@multica/core/hooks/use-file-upload", async () => ({
  ...(await vi.importActual<typeof import("@multica/core/hooks/use-file-upload")>(
    "@multica/core/hooks/use-file-upload",
  )),
  useFileUpload: () => ({ uploadWithToast }),
}));

vi.mock("../../common/actor-avatar", () => ({
  ActorAvatar: ({ actorType, actorId }: { actorType: string; actorId: string }) => (
    <span data-testid="actor-avatar">
      {actorType}:{actorId}
    </span>
  ),
  AgentStatusDot: () => null,
}));

vi.mock("@multica/core/agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/agents")>()),
  useAgentPresenceDetail: () => "loading",
}));

vi.mock("../../editor", async () => ({
  // The lazy-mount controller is pure React (no Tiptap) — use the real one so
  // shell → activate → ready flows behave exactly as in production.
  ...(await vi.importActual<typeof import("../../editor/use-lazy-editor")>(
    "../../editor/use-lazy-editor",
  )),
  // Real submit gate (pure React) driven by the mock editor's
  // `hasActiveUploads` / `onUploadingChange` below.
  ...(await vi.importActual<typeof import("../../editor/use-upload-gate")>(
    "../../editor/use-upload-gate",
  )),
  // Real await-then-render submit contract (pure React) — the composers now
  // delegate their send handler to it.
  ...(await vi.importActual<typeof import("../../editor/use-composer-submit")>(
    "../../editor/use-composer-submit",
  )),
  useEditorUpload: () => ({ uploadWithToast, upload: vi.fn(), uploading: false }),
  useFileDropZone: () => ({
    isDragOver: false,
    dropZoneProps: { "data-testid": "drop-zone" },
  }),
  FileDropOverlay: () => null,
  ContentEditor: forwardRef(function MockContentEditor(
    {
      defaultValue,
      value,
      onUpdate,
      placeholder,
      onUploadFile,
      onUploadingChange,
      onSubmit,
      onReady,
      quickActionMenu,
    }: {
      defaultValue?: string;
      value?: string;
      onUpdate?: (markdown: string) => void;
      placeholder?: string;
      onUploadFile?: (file: File, uploadId: string) => Promise<UploadResult | null>;
      onUploadingChange?: (uploading: boolean) => void;
      onSubmit?: () => void;
      onReady?: () => void;
      quickActionMenu?: QuickActionMenuProp;
    },
    ref: Ref<unknown>,
  ) {
    editorDefaultValues.values.push(defaultValue);
    editorQuickActionMenu.last = quickActionMenu;
    editorUploadSignal.notify = onUploadingChange;
    const initialValue = value ?? defaultValue ?? "";
    const valueRef = useRef(initialValue);
    const dirtyRef = useRef(false);
    const [editorValue, setEditorValue] = useState(initialValue);
    // Mirrors the real editor's `uploading` node attrs: the placeholder exists
    // from before the await until the upload settles, `hasActiveUploads` reads
    // it synchronously, and the host is told through onUploadingChange.
    const inFlightRef = useRef(0);
    // Mirrors `editor.isDestroyed`: a settle continuation after unmount must
    // not write the document or emit onUpdate (uploadAndInsertFile guards on
    // isDestroyed in production).
    const destroyedRef = useRef(false);

    useEffect(() => {
      onReady?.();
      return () => {
        destroyedRef.current = true;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    useEffect(() => {
      if (value === undefined || value === valueRef.current || dirtyRef.current) return;
      valueRef.current = value;
      setEditorValue(value);
    }, [value]);

    useImperativeHandle(ref, () => ({
      getMarkdown: () => valueRef.current,
      adoptContent: (markdown: string) => {
        dirtyRef.current = false;
        valueRef.current = markdown;
        setEditorValue(markdown);
      },
      clearContent: () => {
        dirtyRef.current = false;
        valueRef.current = "";
        setEditorValue("");
      },
      focus: () => { focusCalls.focused += 1; },
      focusAtCoords: focusAtCoordsSpy,
      blur: () => { focusCalls.blurred += 1; },
      uploadFile: async (file: File) => {
        inFlightRef.current += 1;
        if (inFlightRef.current === 1) onUploadingChange?.(true);
        try {
          const result = await onUploadFile?.(file, `mock-upload-${++mockUploadIdSeq}`);
          if (!result || destroyedRef.current) return;
          valueRef.current = `${valueRef.current}\n${result.url}`.trim();
          setEditorValue(valueRef.current);
          onUpdate?.(valueRef.current);
        } finally {
          inFlightRef.current -= 1;
          if (inFlightRef.current === 0 && !destroyedRef.current) onUploadingChange?.(false);
        }
      },
      hasActiveUploads: () => inFlightRef.current > 0,
      // Placeholder rebuild contract: the real handle draws a card for an
      // upload the document is not showing and reports whether it landed.
      // Mocks track ids only — no document to draw into.
      insertUploadPlaceholder: (upload: unknown) => {
        insertPlaceholderSpy(upload);
        return true;
      },
      settleUploadPlaceholder: () => false,
      insertMarkdownAtEnd: (md: string) => {
        insertMarkdownSpy(md);
        if (destroyedRef.current || !insertMarkdownBehavior.succeed) return false;
        valueRef.current = `${valueRef.current}\n\n${md}`.trim();
        setEditorValue(valueRef.current);
        onUpdate?.(valueRef.current);
        return true;
      },
    }));

    return (
      <textarea
        data-testid="editor"
        value={editorValue}
        placeholder={placeholder}
        onChange={(event) => {
          dirtyRef.current = true;
          valueRef.current = event.target.value;
          setEditorValue(event.target.value);
          onUpdate?.(event.target.value);
        }}
        onKeyDown={(event) => {
          // The editor's Mod+Enter submit shortcut — the path that skips the
          // send button entirely.
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") onSubmit?.();
        }}
      />
    );
  }),
}));

function renderWithProviders(ui: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

function renderCommentInput(onSubmit = vi.fn().mockResolvedValue(true)) {
  const ref = createRef<CommentInputRef>();
  const view = renderWithProviders(<CommentInput ref={ref} issueId="issue-1" onSubmit={onSubmit} />);
  return { ...view, onSubmit, ref };
}

function DraftReplyInput(props: ComponentProps<typeof ReplyInput>) {
  const parentId = useCommentDraftStore((s) =>
    (props.draftKey ? s.drafts[props.draftKey]?.replyTarget?.commentId : undefined) ?? props.parentId);
  return <ReplyInput {...props} parentId={parentId} />;
}

function renderReplyInput({
  onSubmit = vi.fn().mockResolvedValue("reply-new"),
  onAccepted,
  size = "sm",
  draftKey,
}: {
  onSubmit?: (content: string, attachmentIds?: string[], suppressAgentIds?: string[]) => Promise<string | boolean>;
  onAccepted?: (commentId: string) => void;
  size?: "sm" | "default";
  draftKey?: `reply:${string}:${string}`;
} = {}) {
  const view = renderWithProviders(
    <DraftReplyInput
      issueId="issue-1"
      parentId="comment-1"
      avatarType="member"
      avatarId="user-1"
      onSubmit={onSubmit}
      onAccepted={onAccepted}
      size={size}
      draftKey={draftKey}
    />,
  );
  return { ...view, onSubmit };
}

// Composers render readonly-first: a static shell until clicked (unless an
// unsent draft exists). Tests that interact with the editor activate it the
// same way a user does.
function activateComposer(shellTestId: "comment-composer-shell" | "reply-composer-shell") {
  fireEvent.click(screen.getByTestId(shellTestId));
}

function getSubmitButton(container: HTMLElement): HTMLButtonElement {
  // Submit is always the last button in a composer's action cluster.
  const buttons = container.querySelectorAll("button");
  const button = buttons[buttons.length - 1];
  if (!button) throw new Error("Expected submit button to render");
  return button;
}

beforeEach(() => {
  uploadWithToast.mockReset();
  apiUploadFile.mockReset();
  apiListWorkspaces.mockReset();
  apiListQuickActions.mockReset();
  apiGetIssue.mockReset().mockResolvedValue({ id: "issue-1", assignee_type: null, assignee_id: null });
  apiListAgents.mockReset().mockResolvedValue([]);
  apiListSquads.mockReset().mockResolvedValue([]);
  apiListMembers.mockReset().mockResolvedValue([{ user_id: "user-1", role: "member", name: "User" }]);
  apiPreviewCommentTriggers.mockReset();
  apiListTasksByIssue.mockReset();
  apiCancelTask.mockReset();
  insertMarkdownSpy.mockReset();
  insertPlaceholderSpy.mockReset();
  insertMarkdownBehavior.succeed = true;
  localStorage.clear();
  useCommentComposerStore.setState({ sticky: true, runningAgentReply: "steer" });
  // The composer's pinning (and the height cap that follows it) is viewport
  // dependent, so a narrow-viewport test must not leak into the next one.
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
  // The draft store is a module singleton — a draft left by a previous test
  // (e.g. the failed-send case) would trip the composers' draft-direct-mount
  // path and hide the shell the next test expects.
  useCommentDraftStore.setState({ drafts: {} });
  editorDefaultValues.values = [];
  editorQuickActionMenu.last = undefined;
  focusCalls.focused = 0;
  focusCalls.blurred = 0;
  focusAtCoordsSpy.mockReset();
});

// ---------------------------------------------------------------------------
// Quick action `/` menu (MUL-5588)
// ---------------------------------------------------------------------------

describe("quick action `/` menu", () => {
  const workspace = { id: "ws-1", slug: "acme", name: "Acme" };

  function renderInWorkspace(ui: ReactNode) {
    apiListWorkspaces.mockResolvedValue([workspace]);
    apiListQuickActions.mockResolvedValue({
      quick_actions: [
        { id: "qa-1", name: "review", description: "Ask for a review", status: "active", assignee_type: "", prompt: "Review this issue" },
        { id: "qa-2", name: "retired", description: "", status: "archived" },
      ],
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderWithI18n(
      <QueryClientProvider client={queryClient}>
        {/* useQuickActionMenu resolves the workspace from the slug context; without
            it the catalog query stays disabled and every menu reads as empty. */}
        <WorkspaceSlugProvider slug="acme">{ui}</WorkspaceSlugProvider>
      </QueryClientProvider>,
    );
    return { ...view, queryClient };
  }

  // Both composers post to the same issue, so `/` must offer the same catalog in
  // both. The reply box shipped without the prop entirely (MUL-5588): its menu
  // listed only the built-in `/note` while the top-level composer listed the
  // workspace's quick actions.
  const composers = [
    {
      name: "top-level comment composer",
      shell: "comment-composer-shell" as const,
      element: <CommentInput issueId="issue-1" onSubmit={vi.fn().mockResolvedValue(true)} />,
    },
    {
      name: "thread reply composer",
      shell: "reply-composer-shell" as const,
      element: (
        <ReplyInput
          issueId="issue-1"
          parentId="comment-1"
          avatarType="member"
          avatarId="user-1"
          onSubmit={vi.fn().mockResolvedValue(true)}
        />
      ),
    },
  ];

  async function replySkillIds({
    timeline,
    parentId = "comment-1",
    targetMissing = false,
    squads = [],
  }: {
    timeline: unknown[];
    parentId?: string;
    targetMissing?: boolean;
    squads?: unknown[];
  }) {
    const agentIds = [
      "cccccccc-cccc-cccc-cccc-cccccccccccc",
      "parent-agent",
      "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      "root-leader",
    ];
    apiGetIssue.mockResolvedValue({
      id: "issue-1",
      assignee_type: "agent",
      assignee_id: "cccccccc-cccc-cccc-cccc-cccccccccccc",
    });
    apiListAgents.mockResolvedValue(agentIds.map((id) => ({
      id,
      runtime_id: "runtime-1",
      archived_at: null,
      owner_id: null,
      permission_mode: "public_to",
      invocation_targets: [{ target_type: "workspace", target_id: null }],
      skills: [{ id: `${id}-skill`, name: id, description: "" }],
    })));
    apiListSquads.mockResolvedValue(squads);
    const view = renderInWorkspace(
      <ReplyInput
        issueId="issue-1"
        parentId={parentId}
        avatarType="member"
        avatarId="user-1"
        targetMissing={targetMissing}
        onSubmit={vi.fn().mockResolvedValue(true)}
      />,
    );
    view.queryClient.setQueryData(issueKeys.timeline("issue-1"), timeline);
    activateComposer("reply-composer-shell");
    await waitFor(() => {
      expect(view.queryClient.getQueryData(issueKeys.detail("ws-1", "issue-1"))).toBeDefined();
      expect(view.queryClient.getQueryData(workspaceKeys.agents("ws-1"))).toHaveLength(agentIds.length);
      if (squads.length) {
        expect(view.queryClient.getQueryData(workspaceKeys.squads("ws-1"))).toHaveLength(squads.length);
      }
    });
    const editor = { state: { doc: { descendants: () => {} } } } as unknown as Editor;
    const ids = editorQuickActionMenu.last?.getSkills?.(editor).map((skill) => skill.id) ?? [];
    expect(apiListTasksByIssue).not.toHaveBeenCalled();
    return ids;
  }

  for (const composer of composers) {
    it(`offers the workspace's active quick actions in the ${composer.name}`, async () => {
      renderInWorkspace(composer.element);
      activateComposer(composer.shell);

      await waitFor(() => {
        expect(editorQuickActionMenu.last?.getQuickActions?.()).toEqual([
          { id: "qa-1", name: "review", description: "Ask for a review" },
        ]);
      });
    });

    it(`builds quick action text from the catalog in the ${composer.name}`, async () => {
      renderInWorkspace(composer.element);
      activateComposer(composer.shell);

      await waitFor(() => {
        expect(editorQuickActionMenu.last?.getQuickActionContent?.("qa-1")).toBe("Review this issue");
      });
    });

    it(`resolves Issue assignee skills in the ${composer.name}`, async () => {
      apiPreviewCommentTriggers.mockResolvedValue({ agents: [], blocked: [] });
      apiGetIssue.mockResolvedValue({
        id: "issue-1",
        assignee_type: "agent",
        assignee_id: "agent-1",
      });
      apiListAgents.mockResolvedValue([{
        id: "agent-1",
        runtime_id: "runtime-1",
        archived_at: null,
        owner_id: null,
        permission_mode: "public_to",
        invocation_targets: [{ target_type: "workspace", target_id: null }],
        skills: [{ id: "skill-1", name: "deploy", description: "Ship changes" }],
      }]);
      renderInWorkspace(composer.element);
      activateComposer(composer.shell);
      const editor = {
        state: { doc: { descendants: () => {} } },
      } as unknown as Editor;

      await waitFor(() => {
        expect(editorQuickActionMenu.last?.getSkills?.(editor).map((skill) => skill.id))
          .toEqual(["skill-1"]);
      });

      fireEvent.change(screen.getByTestId("editor"), { target: { value: "draft" } });
      await waitFor(() => expect(apiPreviewCommentTriggers).toHaveBeenCalled());
      await waitFor(() => expect(editorQuickActionMenu.last?.getSkills?.(editor)).toEqual([]));
    });
  }

  it("uses the parent comment agent's skills in ReplyInput", async () => {
    const parent = {
      type: "comment",
      id: "comment-1",
      actor_type: "agent",
      actor_id: "parent-agent",
      content: "Agent answer",
      parent_id: null,
    };

    expect(await replySkillIds({ timeline: [parent] })).toEqual(["parent-agent-skill"]);
  });

  it("uses the conversation owner when ReplyInput targets a member root", async () => {
    const root = {
      type: "comment",
      id: "root",
      actor_type: "member",
      actor_id: "user-2",
      content: "Please investigate",
      parent_id: null,
    };
    const agentReply = {
      ...root,
      id: "agent-reply",
      actor_type: "agent",
      actor_id: "parent-agent",
      content: "Agent answer",
      parent_id: root.id,
    };

    expect(await replySkillIds({ timeline: [root, agentReply], parentId: root.id }))
      .toEqual(["parent-agent-skill"]);
  });

  it.each([
    {
      name: "agent",
      content: "[@Root](mention://agent/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa) [@Assignee](mention://agent/cccccccc-cccc-cccc-cccc-cccccccccccc)",
      squads: [],
      expected: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa-skill",
    },
    {
      name: "squad",
      content: "[@Team](mention://squad/dddddddd-dddd-dddd-dddd-dddddddddddd) [@Assignee](mention://agent/cccccccc-cccc-cccc-cccc-cccccccccccc)",
      squads: [{ id: "dddddddd-dddd-dddd-dddd-dddddddddddd", leader_id: "root-leader", archived_at: null }],
      expected: "root-leader-skill",
    },
  ])("uses the first root $name mention in ReplyInput", async ({ content, squads, expected }) => {
    const root = {
      type: "comment",
      id: "root",
      actor_type: "member",
      actor_id: "user-2",
      content,
      parent_id: null,
    };
    const reply = { ...root, id: "comment-1", content: "Reply", parent_id: root.id };

    expect(await replySkillIds({ timeline: [root, reply], squads })).toEqual([expected]);
  });

  it("keeps member-to-member ReplyInput threads silent", async () => {
    const root = {
      type: "comment",
      id: "root",
      actor_type: "member",
      actor_id: "user-2",
      content: "Question",
      parent_id: null,
    };
    const reply = { ...root, id: "comment-1", content: "Reply", parent_id: root.id };

    expect(await replySkillIds({ timeline: [root, reply] })).toEqual([]);
  });

  it("returns no ReplyInput skills when the target is missing", async () => {
    const parent = {
      type: "comment",
      id: "comment-1",
      actor_type: "agent",
      actor_id: "parent-agent",
      content: "Agent answer",
      parent_id: null,
    };

    expect(await replySkillIds({ timeline: [parent], targetMissing: true })).toEqual([]);
  });
});

describe("comment composers", () => {
  it("activates and focuses the lazy editor when a panel fills its draft", async () => {
    renderCommentInput();
    expect(screen.getByTestId("comment-composer-shell")).toBeVisible();
    act(() => useCommentDraftStore.getState().setDraft("new:issue-1", "panel answer"));
    await waitFor(() => expect(screen.getByTestId("editor")).toHaveValue("panel answer"));
    expect(focusCalls.focused).toBeGreaterThan(0);
  });

  it("adopts a panel answer over an edited draft and submits the displayed text", async () => {
    const { container, onSubmit, ref } = renderCommentInput();
    activateComposer("comment-composer-shell");
    fireEvent.change(screen.getByTestId("editor"), { target: { value: "old draft" } });
    act(() => {
      ref.current!.adoptContent("panel answer");
      useCommentDraftStore.getState().setDraft("new:issue-1", "panel answer");
    });
    await waitFor(() => expect(screen.getByTestId("editor")).toHaveValue("panel answer"));
    fireEvent.click(getSubmitButton(container));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("panel answer", undefined, undefined, undefined));
  });

  it("keeps dirty editor text when a completed upload appends to the persisted draft", async () => {
    const { container, onSubmit } = renderCommentInput();
    activateComposer("comment-composer-shell");
    fireEvent.change(screen.getByTestId("editor"), { target: { value: "latest typing" } });
    act(() => useCommentDraftStore.getState().appendToDraftContent("new:issue-1", "![upload](https://cdn.example/finished.png)"));
    expect(screen.getByTestId("editor")).toHaveValue("latest typing");
    fireEvent.click(getSubmitButton(container));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("latest typing", undefined, undefined, undefined));
  });

});

describe("composer text surface cursor and click-to-focus", () => {
  it("keeps the I-beam on the main composer's editor host, matching the shell", () => {
    renderCommentInput();
    expect(screen.getByTestId("comment-composer-shell").className).toContain("cursor-text");
    activateComposer("comment-composer-shell");
    expect(screen.getByTestId("editor").parentElement?.className).toContain("cursor-text");
  });

  it("focuses the main editor at the click coordinates on host-padding mousedown", () => {
    renderCommentInput();
    activateComposer("comment-composer-shell");
    focusAtCoordsSpy.mockClear();
    fireEvent.mouseDown(screen.getByTestId("editor").parentElement!, { button: 0, clientX: 140, clientY: 12 });
    expect(focusAtCoordsSpy).toHaveBeenCalledWith({ x: 140, y: 12 });
  });

  it("does not take over presses inside the main composer's host", async () => {
    const { container, onSubmit } = renderCommentInput();
    activateComposer("comment-composer-shell");
    fireEvent.change(screen.getByTestId("editor"), { target: { value: "typed" } });
    focusAtCoordsSpy.mockClear();
    fireEvent.mouseDown(screen.getByTestId("editor"), { button: 0 });
    expect(focusAtCoordsSpy).not.toHaveBeenCalled();
    fireEvent.click(getSubmitButton(container));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
  });

  it("wraps the reply column in a cursor-text surface that owns the vertical padding", () => {
    renderReplyInput();
    expect(screen.getByTestId("reply-composer-shell").className).toContain("cursor-text");
    activateComposer("reply-composer-shell");
    expect(screen.getByTestId("editor").parentElement?.className).toContain("cursor-text");
    const surface = screen.getByTestId("reply-text-surface");
    expect(surface.className).toContain("cursor-text");
    expect(surface.className).toContain("py-2.5");
    expect(surface.contains(screen.getByTestId("editor"))).toBe(true);
  });

  it("focuses the reply editor at the click coordinates on surface-padding mousedown", () => {
    renderReplyInput();
    activateComposer("reply-composer-shell");
    focusAtCoordsSpy.mockClear();
    fireEvent.mouseDown(screen.getByTestId("reply-text-surface"), { button: 0, clientX: 96, clientY: 6 });
    expect(focusAtCoordsSpy).toHaveBeenCalledWith({ x: 96, y: 6 });
  });

  it("does not take over the reply composer's button presses", async () => {
    const { container, onSubmit } = renderReplyInput();
    activateComposer("reply-composer-shell");
    fireEvent.change(screen.getByTestId("editor"), { target: { value: "typed" } });
    focusAtCoordsSpy.mockClear();
    fireEvent.mouseDown(screen.getByRole("button", { name: "Attach file" }), { button: 0 });
    fireEvent.mouseDown(getSubmitButton(container), { button: 0 });
    expect(focusAtCoordsSpy).not.toHaveBeenCalled();
    fireEvent.click(getSubmitButton(container));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
  });

  it("leaves the reply composer's non-primary-button presses untouched", () => {
    renderReplyInput();
    activateComposer("reply-composer-shell");
    focusAtCoordsSpy.mockClear();
    fireEvent.mouseDown(screen.getByTestId("reply-text-surface"), { button: 2, clientX: 10, clientY: 10 });
    expect(focusAtCoordsSpy).not.toHaveBeenCalled();
  });

  it("does not focus the reply editor from the surface while a send is in flight", async () => {
    const pendingSubmit = Promise.withResolvers<boolean>();
    const onSubmit = vi.fn(() => pendingSubmit.promise);
    const { container } = renderReplyInput({ onSubmit });
    activateComposer("reply-composer-shell");
    fireEvent.change(screen.getByTestId("editor"), { target: { value: "sending" } });
    fireEvent.click(getSubmitButton(container));
    await waitFor(() => expect(screen.getByTestId("editor").closest("[aria-busy]")).toHaveAttribute("aria-busy", "true"));
    focusAtCoordsSpy.mockClear();
    fireEvent.mouseDown(screen.getByTestId("reply-text-surface"), { button: 0, clientX: 10, clientY: 4 });
    const column = screen.getByTestId("reply-text-surface").querySelector(".relative")!;
    fireEvent.mouseDown(column, { button: 0, clientX: 10, clientY: 4 });
    expect(focusAtCoordsSpy).not.toHaveBeenCalled();
    await act(async () => {
      pendingSubmit.resolve(true);
      await Promise.resolve();
    });
  });
});
