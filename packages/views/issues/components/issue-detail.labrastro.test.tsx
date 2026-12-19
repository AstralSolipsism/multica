/**
 * IssueDetail Labrastro integrations. The file owns its component-level stubs
 * (editor, virtuoso, API and store doubles) so it no longer shares the removed
 * removed shared harness module with the deep-link suites.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook, screen, waitFor, type RenderResult } from "@testing-library/react";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import { useResolvedExpandStore } from "@multica/core/issues/stores/resolved-expand-store";
import { useCommentCollapseStore } from "@multica/core/issues/stores";
import { useIssueSidebarSectionsStore } from "@multica/core/issues/stores/issue-sidebar-sections-store";
import { useCurrentIssueRenderContext } from "../current-issue-render-context";
import { useHtmlBlockHostActions } from "../../editor/html-block-host-actions";
import type { CommentInputRef } from "./comment-input";
import { useLabrastroHtmlCommentActions } from "./labrastro-html-comment-actions";
import type { Issue, TimelineEntry } from "@multica/core/types";
import enAgents from "../../locales/en/agents.json";
import enCommon from "../../locales/en/common.json";
import enIssues from "../../locales/en/issues.json";
import enForkUi from "../../locales/en/fork-ui.json";

const S = vi.hoisted(() => {
  const mockViewport = { isMobile: false };
  const contentEditorMounts = { count: 0 };
  const readonlyContentRenders: string[] = [];
  const renderedIssueContext: { current: any } = { current: null };
  const renderedHtmlActions: { current: any } = { current: null };
  const descriptionSelectionAction: { current: any } = { current: undefined };
  const emptyDraftAttachments: unknown[] = [];
  const archiveSectionProps: { current: any } = { current: null };
  const mockAuthUser = { id: "user-1", email: "test@test.com", name: "Test User" };
  const mockRecordVisit = vi.fn();
  const setCommentDraft = vi.fn();
  const scrollIntoViewSpy = vi.fn();
  const scrollToIndexSpy = vi.fn();
  const mockOpenModal = vi.fn();
  const mockApiObj: any = {
    getIssue: vi.fn(),
    listTimeline: vi.fn().mockResolvedValue([]),
    listComments: vi.fn().mockResolvedValue([]),
    createComment: vi.fn(),
    updateComment: vi.fn(),
    deleteComment: vi.fn(),
    deleteIssue: vi.fn(),
    updateIssue: vi.fn(),
    listIssueSubscribers: vi.fn().mockResolvedValue([]),
    subscribeToIssue: vi.fn().mockResolvedValue(undefined),
    unsubscribeFromIssue: vi.fn().mockResolvedValue(undefined),
    unsubscribeFromIssueSubtree: vi.fn().mockResolvedValue(undefined),
    listTasksByIssue: vi.fn().mockResolvedValue([]),
    rerunIssue: vi.fn(),
    listTaskMessages: vi.fn().mockResolvedValue([]),
    listChildIssues: vi.fn().mockResolvedValue({ issues: [] }),
    getChildIssueProgress: vi.fn().mockResolvedValue({ progress: [] }),
    getAgentTaskSnapshot: vi.fn().mockResolvedValue([]),
    getWorkspaceWorkingAgents: vi.fn().mockResolvedValue([]),
    listProperties: vi.fn().mockResolvedValue({ properties: [], total: 0 }),
    listIssues: vi.fn().mockResolvedValue({ issues: [], total: 0 }),
    uploadFile: vi.fn(),
    listIssueReactions: vi.fn().mockResolvedValue([]),
    createIssueCollabTicket: vi.fn().mockResolvedValue({ enabled: false }),
    addIssueReaction: vi.fn(),
    removeIssueReaction: vi.fn(),
    listAttachments: vi.fn().mockResolvedValue([]),
    addCommentReaction: vi.fn(),
    removeCommentReaction: vi.fn(),
    listMembers: vi.fn().mockResolvedValue([{ user_id: "user-1", name: "Test User", email: "test@test.com", role: "admin" }]),
    listAgents: vi.fn().mockResolvedValue([]),
    getAgent: vi.fn().mockResolvedValue(null),
    listRuntimes: vi.fn().mockResolvedValue([]),
    getProject: vi.fn(),
    listProjects: vi.fn().mockResolvedValue({ projects: [] }),
  };
  return {
    mockViewport, contentEditorMounts, readonlyContentRenders, renderedIssueContext,
    renderedHtmlActions, descriptionSelectionAction, emptyDraftAttachments,
    archiveSectionProps, mockAuthUser, mockRecordVisit, setCommentDraft,
    scrollIntoViewSpy, scrollToIndexSpy, mockOpenModal, mockApiObj,
  };
});

const {
  renderedHtmlActions, archiveSectionProps, setCommentDraft,
  scrollIntoViewSpy, scrollToIndexSpy, mockApiObj,
} = S;


export const TEST_RESOURCES = { en: { agents: enAgents, common: enCommon, issues: enIssues, "fork-ui": enForkUi } };

export const mockIssue: Issue = {
  id: "issue-1",
  workspace_id: "ws-1",
  number: 1,
  identifier: "TES-1",
  title: "Implement authentication",
  description: "Add JWT auth to the backend",
  status: "in_progress",
  priority: "high",
  assignee_type: "member",
  assignee_id: "user-1",
  creator_type: "member",
  creator_id: "user-1",
  parent_issue_id: null,
  project_id: null,
  position: 0,
  stage: null,
  start_date: null,
  due_date: "2026-06-01T00:00:00Z",
  metadata: {},
  properties: {},
  created_at: "2026-01-15T00:00:00Z",
  updated_at: "2026-01-20T00:00:00Z",
  revision: 3,
};

export const mockTimeline: TimelineEntry[] = [
  {
    type: "comment", id: "comment-1", actor_type: "member", actor_id: "user-1",
    content: "Started working on this", parent_id: null,
    created_at: "2026-01-16T00:00:00Z", updated_at: "2026-01-16T00:00:00Z",
    comment_type: "comment",
  },
  {
    type: "comment", id: "comment-2", actor_type: "agent", actor_id: "agent-1",
    content: "I can help with this", parent_id: null,
    created_at: "2026-01-17T00:00:00Z", updated_at: "2026-01-17T00:00:00Z",
    comment_type: "comment",
  },
];


vi.mock("@multica/ui/hooks/use-mobile", () => ({
  useIsMobile: () => S.mockViewport.isMobile,
}));

// useWorkspaceId() derives from useCurrentWorkspace (relative import inside
// @multica/core/hooks.tsx). vi.mock("@multica/core/paths") only intercepts
// the bare-specifier, not the internal relative import. Mock the hooks module
// directly so the bridge hook returns the test UUID.
vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

vi.mock("../../you-should-know/archive/archive-section", () => ({
  YouShouldKnowArchiveSection: (props: unknown) => {
    S.archiveSectionProps.current = props;
    return null;
  },
}));

vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(
    (selector?: any) => {
      const state = { user: S.mockAuthUser, isAuthenticated: true };
      return selector ? selector(state) : state;
    },
    { getState: () => ({ user: S.mockAuthUser, isAuthenticated: true }) },
  ),
  registerAuthStore: vi.fn(),
  createAuthStore: vi.fn(),
}));

// Mock @multica/core/workspace/hooks
vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({
    getMemberName: (id: string) => (id === "user-1" ? "Test User" : "Unknown"),
    getAgentName: (id: string) => (id === "agent-1" ? "Claude Agent" : "Unknown Agent"),
    getActorName: (type: string, id: string) => {
      if (type === "member" && id === "user-1") return "Test User";
      if (type === "agent" && id === "agent-1") return "Claude Agent";
      return "Unknown";
    },
    getActorInitials: (type: string) => (type === "member" ? "TU" : "CA"),
    getActorAvatarUrl: () => null,
  }),
}));

// Mock workspace queries
vi.mock("@multica/core/workspace/queries", () => ({
  memberListOptions: () => ({
    queryKey: ["workspaces", "ws-1", "members"],
    queryFn: () => Promise.resolve([{ user_id: "user-1", name: "Test User", email: "test@test.com", role: "admin" }]),
  }),
  agentListOptions: () => ({
    queryKey: ["workspaces", "ws-1", "agents"],
    queryFn: () => S.mockApiObj.listAgents(),
  }),
  squadListOptions: () => ({
    queryKey: ["workspaces", "ws-1", "squads"],
    queryFn: () => Promise.resolve([]),
  }),
  assigneeFrequencyOptions: () => ({
    queryKey: ["workspaces", "ws-1", "assignee-frequency"],
    queryFn: () => Promise.resolve([]),
  }),
  workspaceListOptions: () => ({
    queryKey: ["workspaces"],
    queryFn: () => Promise.resolve([{ id: "ws-1", name: "Test WS", slug: "test" }]),
  }),
}));

// Mock @multica/core/paths — after the URL-driven workspace refactor,
// useCurrentWorkspace / useWorkspacePaths derive from the workspace slug in
// URL Context. Tests don't mount a real route, so we short-circuit to fixtures.
vi.mock("@multica/core/paths", async () => {
  const actual = await vi.importActual<typeof import("@multica/core/paths")>(
    "@multica/core/paths",
  );
  return {
    ...actual,
    useCurrentWorkspace: () => ({ id: "ws-1", name: "Test WS", slug: "test" }),
    useWorkspacePaths: () => actual.paths.workspace("test"),
  };
});

// Injectable navigation: the provider passes the adapter value through into a
// context the tests can feed with a REAL platform adapter (the web/desktop
// deep-link integration suites); without one, views fall back to an inert
// stub like before.
const testNavigation = vi.hoisted(() => ({ Ctx: null as unknown as React.Context<any> }));
vi.mock("../../navigation", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const Ctx = React.createContext<any>(null);
  testNavigation.Ctx = Ctx;
  return {
    // Real hold hook (pure React) used by the Work panel's issue header.
    ...(await vi.importActual<typeof import("../../navigation/use-held-until-arrival")>(
      "../../navigation/use-held-until-arrival",
    )),
    AppLink: ({ children, href, ...props }: any) => (
      <a href={href} {...props}>
        {children}
      </a>
    ),
    useNavigation: () =>
      React.useContext(Ctx) ?? {
        push: vi.fn(),
        pathname: "/issues/issue-1",
        getShareableUrl: (p: string) => `https://app.multica.com${p}`,
      },
    useBackOrReplace: () => vi.fn(),
    NavigationProvider: ({ value, children }: { value: unknown; children: React.ReactNode }) =>
      React.createElement(Ctx.Provider, { value }, children),
  };
});

// Mock editor components (Tiptap requires real DOM)
vi.mock("../../editor", async () => ({
  // Real lazy-mount controller (pure React, no Tiptap) so readonly-first
  // shell → activate → ready flows behave exactly as in production.
  ...(await vi.importActual<typeof import("../../editor/use-lazy-editor")>(
    "../../editor/use-lazy-editor",
  )),
  // Real submit gate (pure React) — see comment-composers.test.tsx.
  ...(await vi.importActual<typeof import("../../editor/use-upload-gate")>(
    "../../editor/use-upload-gate",
  )),
  // Real await-then-render submit hook (pure React) so comment/reply/edit
  // composers run the production submit path.
  ...(await vi.importActual<typeof import("../../editor/use-composer-submit")>(
    "../../editor/use-composer-submit",
  )),
  useEditorUpload: () => ({
    uploadWithToast: vi.fn(),
    upload: vi.fn(),
    uploading: false,
  }),
  useFileDropZone: () => ({ isDragOver: false, dropZoneProps: {} }),
  FileDropOverlay: () => null,
  // No-op so comment-card's AttachmentList can render without hitting the
  // real API singleton; tests that care about download wiring should write
  // dedicated specs against `use-download-attachment.test.tsx`.
  useDownloadAttachment: () => vi.fn(),
  // Inert preview hook — comment-card's AttachmentList uses it to gate the
  // Eye button. Dedicated coverage lives in attachment-preview-modal.test.tsx.
  useAttachmentPreview: () => ({
    open: vi.fn(),
    tryOpen: () => false,
    modal: null,
  }),
  // Pass-through: the detail page wraps its column in the preview-sequence
  // provider, but paging between files is covered in
  // preview-sequence-context.test.tsx against the real provider.
  PreviewSequenceProvider: ({ children }: { children: React.ReactNode }) =>
    children,
  ImageThumbnailsProvider: ({ children }: { children: React.ReactNode }) =>
    children,
  usePreviewSequence: () => ({ openAt: () => false }),
  collectPreviewSequence: () => [],
  // Comment attachments render as their filename — the viewer and file cards
  // have their own suites.
  AttachmentDownloadProvider: ({ children }: { children: React.ReactNode }) =>
    children,
  Attachment: ({ attachment }: { attachment: { filename?: string } }) => (
    <span data-testid="comment-attachment">{attachment.filename}</span>
  ),
  isPreviewable: () => false,
  ReadonlyContent: ({ content }: { content: string }) => {
    S.renderedHtmlActions.current = useHtmlBlockHostActions();
    S.renderedIssueContext.current = useCurrentIssueRenderContext();
    S.readonlyContentRenders.push(content);
    return <div data-testid="readonly-content">{content}</div>;
  },
  ContentEditor: forwardRef(function MockContentEditor(
    {
      defaultValue,
      value: syncedValue,
      onUpdate,
      placeholder,
      flushPendingOnUnmount,
      onReady,
      selectionAction,
    }: any,
    ref: any,
  ) {
    const initialValue = syncedValue ?? defaultValue ?? "";
    if (syncedValue !== undefined) S.descriptionSelectionAction.current = selectionAction;
    const valueRef = useRef(initialValue);
    const baseRef = useRef(initialValue);
    const [editorValue, setEditorValue] = useState(initialValue);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    // Mirrors the real editor's dirty guard: once the user has typed, an
    // external `value` change is refused so it cannot clobber unsaved bytes.
    // Only the imperative adoptContent channel lands after that point.
    const dirtyRef = useRef(false);
    useEffect(() => {
      S.contentEditorMounts.count += 1;
      onReady?.();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    useEffect(() => {
      if (syncedValue === undefined || dirtyRef.current) return;
      valueRef.current = syncedValue;
      baseRef.current = syncedValue;
      setEditorValue(syncedValue);
    }, [syncedValue]);
    useImperativeHandle(ref, () => ({
      getMarkdown: () => valueRef.current,
      clearContent: () => {
        valueRef.current = "";
        dirtyRef.current = false;
        setEditorValue("");
      },
      // The real handle applies content the `value` prop cannot land (a dirty
      // editor refuses external syncs) and does so without emitting an update.
      adoptContent: (markdown: string) => {
        valueRef.current = markdown;
        baseRef.current = markdown;
        dirtyRef.current = false;
        setEditorValue(markdown);
      },
      focus: () => textareaRef.current?.focus(),
      focusAtCoords: () => {},
      // The top-level composer blurs after a posted comment (afterAccepted).
      blur: () => {},
      // Read by the submit-time upload gate; no uploads are exercised here.
      hasActiveUploads: () => false,
      // Placeholder rebuild contract: the real handle draws a card for an
      // upload the document is not showing and reports whether it landed.
      // Mocks track ids only — no document to draw into.
      insertUploadPlaceholder: () => true,
      settleUploadPlaceholder: () => false,
      uploadFile: () => {},
    }));
    return (
      <textarea
        ref={textareaRef}
        value={editorValue}
        onChange={(e) => {
          valueRef.current = e.target.value;
          dirtyRef.current = true;
          setEditorValue(e.target.value);
          onUpdate?.(e.target.value, baseRef.current);
        }}
        placeholder={placeholder}
        data-testid="rich-text-editor"
        data-flush-on-unmount={flushPendingOnUnmount ? "true" : undefined}
      />
    );
  }),
  TitleEditor: forwardRef(function MockTitleEditor(
    { defaultValue, placeholder, onBlur, onChange, onReady }: any,
    ref: any,
  ) {
    const valueRef = useRef(defaultValue || "");
    const [value, setValue] = useState(defaultValue || "");
    useEffect(() => {
      onReady?.();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    useImperativeHandle(ref, () => ({
      getText: () => valueRef.current,
      focus: () => {},
      focusAtCoords: () => {},
    }));
    return (
      <input
        value={value}
        onChange={(e) => {
          valueRef.current = e.target.value;
          setValue(e.target.value);
          onChange?.(e.target.value);
        }}
        onBlur={() => onBlur?.(valueRef.current)}
        placeholder={placeholder}
        data-testid="title-editor"
      />
    );
  }),
}));

// Mock common components
vi.mock("../../common/actor-avatar", () => ({
  ActorAvatar: ({ actorType, actorId }: any) => (
    <span data-testid="actor-avatar">
      {actorType}:{actorId}
    </span>
  ),
}));

vi.mock("../../projects/components/project-picker", () => ({
  ProjectPicker: () => <span data-testid="project-picker">Project</span>,
}));

vi.mock("@multica/core/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/api")>();
  return {
    ...actual,
    api: S.mockApiObj,
    getApi: () => S.mockApiObj,
    setApiInstance: vi.fn(),
  };
});

// Mock recent issues store + reactive in-memory stand-ins; real stores where
// the behavior under test runs through them.
vi.mock("@multica/core/issues/stores", async () => ({
  // Real store, not a stub: resolved-thread expand/collapse behavior under
  // test runs through it. Deep import keeps the persisted sibling stores
  // (which need localStorage) out of this mock.
  ...(await vi.importActual<
    typeof import("@multica/core/issues/stores/resolved-expand-store")
  >("@multica/core/issues/stores/resolved-expand-store")),
  // Real store: sub-issue display tests drive it with setState, and the
  // component reads it through the barrel — both must hit the same instance.
  ...(await vi.importActual<
    typeof import("@multica/core/issues/stores/sub-issue-display-store")
  >("@multica/core/issues/stores/sub-issue-display-store")),
  // Real store, in-memory (no localStorage): backs the sub-issues section's
  // collapsed state.
  ...(await vi.importActual<
    typeof import("@multica/core/issues/stores/sub-issues-collapse-store")
  >("@multica/core/issues/stores/sub-issues-collapse-store")),
  // Real store, in-memory: the sidebar reads its section order and visibility.
  ...(await vi.importActual<
    typeof import("@multica/core/issues/stores/issue-sidebar-sections-store")
  >("@multica/core/issues/stores/issue-sidebar-sections-store")),
  // Real store, in-memory: single-comment body folding & reader modal state.
  ...(await vi.importActual<
    typeof import("@multica/core/issues/stores/comment-body-fold-store")
  >("@multica/core/issues/stores/comment-body-fold-store")),
  useRecentIssuesStore: Object.assign(
    (selector?: any) => {
      const state = { byWorkspace: {}, recordVisit: S.mockRecordVisit, pruneWorkspaces: vi.fn() };
      return selector ? selector(state) : state;
    },
    {
      getState: () => ({
        byWorkspace: {},
        recordVisit: S.mockRecordVisit,
        pruneWorkspaces: vi.fn(),
      }),
    },
  ),
  selectRecentIssues: () => () => [],
  // Reactive in-memory stand-in: a quick-jump to a reply reopens a thread the
  // reader collapsed, so the card has to re-render when `toggle` runs.
  useCommentCollapseStore: (await vi.importActual<typeof import("zustand")>("zustand")).create<{
    collapsedByIssue: Record<string, string[]>;
    isCollapsed: (issueId: string, commentId: string) => boolean;
    toggle: (issueId: string, commentId: string) => void;
  }>()((set, get) => ({
    collapsedByIssue: {},
    isCollapsed: (issueId, commentId) => get().collapsedByIssue[issueId]?.includes(commentId) ?? false,
    toggle: (issueId, commentId) =>
      set((s) => {
        const current = s.collapsedByIssue[issueId] ?? [];
        return {
          collapsedByIssue: {
            ...s.collapsedByIssue,
            [issueId]: current.includes(commentId)
              ? current.filter((c) => c !== commentId)
              : [...current, commentId],
          },
        };
      }),
  })),
  useCommentDraftStore: Object.assign(
    (selector?: any) => {
      const state = {
        drafts: {} as Record<string, { content: string; attachments: unknown[]; updatedAt: number }>,
        getDraft: () => undefined,
        getAnnotations: () => S.emptyDraftAttachments,
        getAttachments: () => S.emptyDraftAttachments,
        getUploads: () => S.emptyDraftAttachments,
        setDraft: () => {},
        setAttachments: () => {},
        addUpload: () => {},
        settleUpload: () => {},
        failUpload: () => {},
        removeUpload: () => {},
        clearDraft: () => {},
      };
      return selector ? selector(state) : state;
    },
    {
      getState: () => ({
        drafts: {} as Record<string, { content: string; attachments: unknown[]; updatedAt: number }>,
        getDraft: () => undefined,
        getAnnotations: () => S.emptyDraftAttachments,
        getAttachments: () => S.emptyDraftAttachments,
        getUploads: () => S.emptyDraftAttachments,
        setDraft: S.setCommentDraft,
        setAttachments: () => {},
        addUpload: () => {},
        settleUpload: () => {},
        failUpload: () => {},
        removeUpload: () => {},
        clearDraft: () => {},
      }),
    },
  ),
  useCommentComposerStore: Object.assign(
    (selector?: any) => {
      const state = { sticky: true, runningAgentReply: "steer", toggleSticky: () => {} };
      return selector ? selector(state) : state;
    },
    {
      getState: () => ({ sticky: true, runningAgentReply: "steer", toggleSticky: () => {} }),
    },
  ),
}));

// Mock react-virtuoso: jsdom has no real layout, so the real Virtuoso would
// compute a 0-height viewport and render nothing. The mock renders every item
// inline so id="comment-..." nodes are available to the exact-anchor effect,
// reports a measured list height through totalListHeightChanged (the landing
// effect gates on it), and completes scrollIntoView/scrollToIndex jumps
// synchronously — mirroring the richer mock in issue-detail.test.tsx, which
// the platform deep-link suites share through this harness.
interface MockVirtuosoHandle {
  scrollIntoView: (location: { offset?: number; done?: () => void }) => void;
  scrollToIndex: (location: { offset?: number; done?: () => void }) => void;
}
vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    { data, itemContent, computeItemKey, customScrollParent, totalListHeightChanged }: {
      data: unknown[];
      itemContent: (i: number, item: unknown) => unknown;
      computeItemKey: (i: number, item: unknown) => React.Key;
      customScrollParent?: HTMLElement;
      totalListHeightChanged?: (height: number) => void;
    },
    ref: React.ForwardedRef<MockVirtuosoHandle>,
  ) {
    const mounted = useRef(false);
    useEffect(() => {
      if (mounted.current) return;
      mounted.current = true;
      totalListHeightChanged?.(1000);
    }, [totalListHeightChanged]);
    const jump = (location: { offset?: number; done?: () => void }) => {
      if (location.offset !== undefined && customScrollParent) {
        customScrollParent.scrollTop = location.offset;
      }
      location.done?.();
    };
    useImperativeHandle(ref, () => ({
      scrollIntoView: (location) => jump(location),
      scrollToIndex: (location) => {
        S.scrollToIndexSpy(location);
        jump(location);
      },
    }));
    return (
      <div data-testid="virtuoso-mock">
        {data.map((item, i) => (
          <div key={computeItemKey(i, item)}>{itemContent(i, item) as React.ReactElement}</div>
        ))}
      </div>
    );
  }),
}));

// jsdom's HTMLElement.prototype.scrollIntoView is a no-op stub; replace it
// with a spy so the deep-link effect's call can be observed.
beforeEach(() => {
  S.scrollIntoViewSpy.mockClear();
  S.scrollToIndexSpy.mockClear();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: S.scrollIntoViewSpy,
  });
  // The resolved-expand store is module-global (not per-mount like the old
  // useState); reset so one test's expansions can't leak into the next.
  useResolvedExpandStore.setState({ expandedByIssue: {} });
  useCommentCollapseStore.setState({ collapsedByIssue: {} });
});

vi.mock("@multica/core/modals", () => ({
  useModalStore: Object.assign(
    (selector?: (state: { open: typeof S.mockOpenModal }) => unknown) => {
      const state = { open: S.mockOpenModal };
      return selector ? selector(state) : state;
    },
    { getState: () => ({ open: S.mockOpenModal }) },
  ),
}));

// Mock core/hooks/use-file-upload
vi.mock("@multica/core/hooks/use-file-upload", () => ({
  useFileUpload: () => ({ uploadWithToast: vi.fn().mockResolvedValue("https://example.com/file.png") }),
}));

// Mock realtime
vi.mock("@multica/core/realtime", () => ({
  useWSEvent: vi.fn(),
  useWSReconnect: vi.fn(),
  useWS: () => ({ subscribe: vi.fn(() => () => {}), onReconnect: vi.fn(() => () => {}) }),
  WSProvider: ({ children }: { children: React.ReactNode }) => children,
  useRealtimeSync: () => {},
}));

// Mock sonner
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

// Mock react-resizable-panels (used by @multica/ui/components/ui/resizable)
vi.mock("react-resizable-panels", () => ({
  Group: ({ children, ...props }: any) => <div data-testid="panel-group" {...props}>{children}</div>,
  Panel: ({ children, ...props }: any) => <div data-testid="panel" {...props}>{children}</div>,
  Separator: ({ children, ...props }: any) => <div data-testid="panel-handle" {...props}>{children}</div>,
  useDefaultLayout: () => ({ defaultLayout: undefined, onLayoutChanged: vi.fn() }),
  usePanelRef: () => ({ current: { isCollapsed: () => false, expand: vi.fn(), collapse: vi.fn() } }),
}));

// ---------------------------------------------------------------------------
// Component under test — imported after every vi.mock above is registered.
// ---------------------------------------------------------------------------

import { IssueDetail } from "./issue-detail";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
}

export function renderIssueDetail(issueId = "issue-1", options: {
  commentDraftRequest?: { content: string; token: number } | null;
  onCommentDraftRequestHandled?: () => void;
  queryClient?: QueryClient;
} = {}): RenderResult {
  const { queryClient = createTestQueryClient(), ...detailProps } = options;
  return render(
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      <QueryClientProvider client={queryClient}>
        <IssueDetail issueId={issueId} {...detailProps} />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

export const highlightedCommentBackgroundClass =
  "bg-[color-mix(in_srgb,var(--card)_95%,var(--brand)_5%)]";

export function hasHighlightedCommentBackground(root: ParentNode | null): boolean {
  if (!root) return false;

  const elements = root instanceof Element
    ? [root, ...Array.from(root.querySelectorAll("[class]"))]
    : Array.from(root.querySelectorAll("[class]"));

  return elements.some(
    (el) => typeof el.className === "string" && el.className.includes(highlightedCommentBackgroundClass),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  archiveSectionProps.current = null;
  renderedHtmlActions.current = null;
  mockApiObj.getIssue.mockResolvedValue(mockIssue);
  mockApiObj.listTimeline.mockResolvedValue(mockTimeline);
  mockApiObj.listAttachments.mockResolvedValue([]);
  mockApiObj.listComments.mockResolvedValue([]);
  mockApiObj.listIssueReactions.mockResolvedValue([]);
  mockApiObj.listIssueSubscribers.mockResolvedValue([]);
  mockApiObj.listChildIssues.mockResolvedValue({ issues: [] });
  mockApiObj.getChildIssueProgress.mockResolvedValue({ progress: [] });
  mockApiObj.getAgentTaskSnapshot.mockResolvedValue([]);
  mockApiObj.getWorkspaceWorkingAgents.mockResolvedValue([]);
  mockApiObj.listProperties.mockResolvedValue({ properties: [], total: 0 });
  mockApiObj.listIssues.mockResolvedValue({ issues: [], total: 0 });
  mockApiObj.listTasksByIssue.mockResolvedValue([]);
  mockApiObj.listTaskMessages.mockResolvedValue([]);
  mockApiObj.listMembers.mockResolvedValue([
    { user_id: "user-1", name: "Test User", email: "test@test.com", role: "admin" },
  ]);
  mockApiObj.listAgents.mockResolvedValue([]);
  useIssueSidebarSectionsStore.getState().reset();
});

describe("IssueDetail Labrastro integrations", () => {
  it("observes the issue list without fetching it", async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    renderIssueDetail("issue-1", { queryClient });
    await screen.findByText("Implement authentication");
    await waitFor(() => expect(mockApiObj.getIssue).toHaveBeenCalledTimes(1));
    expect(mockApiObj.listIssues).not.toHaveBeenCalled();
  });

  it("submits decision-card answers as top-level comments and reports failures", async () => {
    const created = { ...mockTimeline[0]!, id: "html-answer", content: "answer" };
    mockApiObj.createComment.mockResolvedValue(created);
    renderIssueDetail();
    await screen.findByText("Implement authentication");
    await waitFor(() => expect(renderedHtmlActions.current?.submitComment).toBeDefined());
    let ok: boolean | undefined;
    await act(async () => { ok = await renderedHtmlActions.current!.submitComment!("answer", "card"); });
    expect(ok).toBe(true);
    expect(mockApiObj.createComment).toHaveBeenCalledWith(mockIssue.id, "answer", undefined, undefined, undefined, undefined, undefined, expect.any(String));
    await waitFor(() => expect(scrollToIndexSpy).toHaveBeenCalled());
    scrollToIndexSpy.mockClear();
    mockApiObj.createComment.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { ok = await renderedHtmlActions.current!.submitComment!("retry", "card"); });
    expect(ok).toBe(false);
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
  });

  it("writes decision-card answers to this issue's draft and scrolls to its composer", async () => {
    renderIssueDetail();
    await screen.findByText("Implement authentication");
    await waitFor(() => expect(renderedHtmlActions.current?.fillComment).toBeDefined());
    act(() => renderedHtmlActions.current!.fillComment!("answer"));
    expect(setCommentDraft).toHaveBeenCalledWith(`new:${mockIssue.id}`, "answer");
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "end" });
  });

  it("consumes a cold Peek draft request after the detail and composer mount", async () => {
    const coldRead = Promise.withResolvers<typeof mockIssue>();
    mockApiObj.getIssue.mockReturnValueOnce(coldRead.promise);
    const onHandled = vi.fn();
    renderIssueDetail("issue-1", {
      commentDraftRequest: { content: "cold answer", token: 1 },
      onCommentDraftRequestHandled: onHandled,
    });
    expect(onHandled).not.toHaveBeenCalled();
    act(() => coldRead.resolve(mockIssue));
    const editor = await screen.findByPlaceholderText("Leave a comment...");
    await waitFor(() => expect(onHandled).toHaveBeenCalled());
    expect(editor).toHaveValue("cold answer");
    await waitFor(() => expect(editor).toHaveFocus());
  });

  it("consumes each comment draft request token only once", () => {
    const adoptContent = vi.fn();
    const input = { adoptContent, focus: vi.fn() } as unknown as CommentInputRef;
    const scrollIntoView = vi.fn();
    const composer = document.createElement("div");
    composer.scrollIntoView = scrollIntoView;
    const onHandled = vi.fn();
    const initialProps = {
      issueId: "issue-1",
      submitComment: vi.fn(async () => false as const),
      scrollToTimelineBottom: vi.fn(),
      commentInputRef: { current: input },
      composerRef: { current: composer },
      commentDraftRequest: { content: "first", token: 1 },
      loading: false,
      landingChromeHeld: false,
      onCommentDraftRequestHandled: onHandled,
    };
    const { rerender } = renderHook(
      (props: typeof initialProps) => useLabrastroHtmlCommentActions(props),
      { initialProps },
    );
    expect(adoptContent).toHaveBeenCalledWith("first");
    expect(onHandled).toHaveBeenCalledTimes(1);

    rerender({ ...initialProps, commentDraftRequest: { content: "ignored", token: 1 } });
    expect(adoptContent).toHaveBeenCalledTimes(1);
    expect(onHandled).toHaveBeenCalledTimes(1);

    rerender({ ...initialProps, commentDraftRequest: { content: "second", token: 2 } });
    expect(adoptContent).toHaveBeenCalledWith("second");
    expect(onHandled).toHaveBeenCalledTimes(2);
  });

  it("explicitly adopts a filled decision-card answer in an already edited composer", async () => {
    renderIssueDetail();
    await screen.findByText("Implement authentication");
    fireEvent.click(screen.getByTestId("comment-composer-shell"));
    const editor = await screen.findByPlaceholderText("Leave a comment...");
    fireEvent.change(editor, { target: { value: "existing draft" } });
    act(() => renderedHtmlActions.current!.fillComment!("panel answer"));
    expect(editor).toHaveValue("panel answer");
  });

  it("passes the timeline jump helper and creation times to the YSK archive", async () => {
    const reply = {
      ...mockTimeline[1]!, id: "archive-reply", parent_id: "comment-1",
      content: "Reply the archive points at", created_at: "2026-01-18T00:00:00Z",
      updated_at: "2026-01-18T05:00:00Z",
    };
    mockApiObj.listTimeline.mockResolvedValue([mockTimeline[0]!, reply]);
    renderIssueDetail();
    await screen.findByText("Started working on this");
    const props = archiveSectionProps.current as {
      issueId: string;
      identifier: string;
      onJumpToComment: (commentId: string) => void;
      commentTime: (commentId: string) => string | undefined;
    };
    expect(props.issueId).toBe("issue-1");
    expect(props.identifier).toBe("TES-1");
    expect(props.commentTime("archive-reply")).toBe("2026-01-18T00:00:00Z");
    expect(props.commentTime("not-in-timeline")).toBeUndefined();
    scrollToIndexSpy.mockClear();
    act(() => props.onJumpToComment("archive-reply"));
    await waitFor(() => expect(scrollToIndexSpy).toHaveBeenCalledWith({ index: 0, align: "start", offset: -16 }));
    await waitFor(() => expect(
      hasHighlightedCommentBackground(document.getElementById("comment-archive-reply")),
    ).toBe(true));
  });
});
