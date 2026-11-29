import {
  cloneElement,
  forwardRef,
  useImperativeHandle,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@multica/core/types";
import { I18nProvider } from "@multica/core/i18n/react";
import enCommon from "../locales/en/common.json";
import enModals from "../locales/en/modals.json";
import enEditor from "../locales/en/editor.json";
import enIssues from "../locales/en/issues.json";

const TEST_RESOURCES = {
  // `editor` carries the shared upload-gate copy ("Uploading...").
  en: { common: enCommon, modals: enModals, editor: enEditor, issues: enIssues },
};

function I18nWrapper({ children }: { children: ReactNode }) {
  return (
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      {children}
    </I18nProvider>
  );
}

const mockParentIssue = vi.hoisted(() => ({ value: null as Issue | null }));
const mockPush = vi.hoisted(() => vi.fn());
const mockCreateIssue = vi.hoisted(() => vi.fn());
const mockRecordAssigneePick = vi.hoisted(() => vi.fn());
const assigneePickerProps = vi.hoisted(() => ({ recordPicks: undefined as boolean | undefined }));
type VoiceOptions = { insert: (text: string) => boolean; submit?: () => void };
const voiceOptions = vi.hoisted(() => ({ last: null as VoiceOptions | null }));

// Voice input has its own tests; here only its wiring to the editor matters.
vi.mock("../voice", () => ({
  useComposerVoice: (options: VoiceOptions) => {
    voiceOptions.last = options;
    return { rootRef: () => {}, onFocusCapture: () => {} };
  },
  VoiceDialogFooter: ({ children }: { children: ReactNode }) => children,
  VoiceMicButton: () => null,
}));
const mockCreateCommentSubIssue = vi.hoisted(() => vi.fn());
const mockAttachLabel = vi.hoisted(() => vi.fn());
const mockListProperties = vi.hoisted(() => vi.fn());
const mockSetIssueProperty = vi.hoisted(() => vi.fn());
const mockSetShared = vi.hoisted(() => vi.fn());
const mockSetManual = vi.hoisted(() => vi.fn());
const mockSetAgent = vi.hoisted(() => vi.fn());
const mockSetActiveMode = vi.hoisted(() => vi.fn());
const mockBeginBatchContinuation = vi.hoisted(() => vi.fn());
const mockClearDraft = vi.hoisted(() => vi.fn());
const mockEndBatchContinuation = vi.hoisted(() => vi.fn());
const mockSetLastAssignee = vi.hoisted(() => vi.fn());
const mockSetKeepOpen = vi.hoisted(() => vi.fn());
const mockToastCustom = vi.hoisted(() => vi.fn());
const mockToastDismiss = vi.hoisted(() => vi.fn());
const mockToastError = vi.hoisted(() => vi.fn());
// Uploads flow through the module-level coordinator, which calls
// `api.uploadFile(file, ctx, signal)` (MUL-5181 L2). Tests drive uploads by
// mocking that call; it resolves a plain server Attachment row.
const mockApiUploadFile = vi.hoisted(() => vi.fn());

type DraftAttachment = {
  id: string;
  workspace_id: string;
  issue_id: string | null;
  comment_id: string | null;
  chat_session_id: string | null;
  chat_message_id: string | null;
  uploader_type: string;
  uploader_id: string;
  filename: string;
  url: string;
  download_url: string;
  markdown_url: string;
  content_type: string;
  size_bytes: number;
  created_at: string;
};

// Coordinator-owned upload entry persisted in the shared pool (MUL-5181 L2).
type DraftUploadEntry = {
  clientUploadId: string;
  status: "uploading" | "uploaded" | "failed" | "interrupted";
  filename: string;
  size: number;
  contentType?: string;
  attachment?: DraftAttachment;
  error?: string;
};

const emptyIssueDraft = () => ({
  shared: {
    projectId: undefined as string | undefined,
    priority: "none" as "none" | "low" | "medium" | "high" | "urgent",
    dueDate: null as string | null,
    attachments: [] as DraftUploadEntry[],
  },
  manual: {
    title: "",
    description: "",
    status: "todo" as string,
    startDate: null as string | null,
    assigneeType: undefined as "agent" | "squad" | "member" | undefined,
    assigneeId: undefined as string | undefined,
    assigneePick: undefined as { type: "agent" | "squad" | "member"; id: string } | undefined,
    labelIds: [] as string[],
    blocked_by: [] as string[],
    propertyValues: {} as Record<string, string | number | boolean | string[]>,
  },
  agent: {
    prompt: "",
    actorType: undefined as "agent" | "squad" | undefined,
    actorId: undefined as string | undefined,
  },
  activeMode: "manual" as "manual" | "agent",
});

const mockDraftStore = {
  draft: emptyIssueDraft(),
  lastAssigneeType: undefined as "agent" | "squad" | "member" | undefined,
  lastAssigneeId: undefined as string | undefined,
  // The keep-open reset's snapshot. Mirrors the store: the batch reset records
  // the draft it produced, so a later change is a user edit while an untouched
  // continuation is still "no draft" (see draft-store.test.ts for the
  // predicate's own coverage).
  batchContinuationBaseline: undefined as ReturnType<typeof emptyIssueDraft> | undefined,
  setShared: mockSetShared,
  setManual: mockSetManual,
  setAgent: mockSetAgent,
  setActiveMode: mockSetActiveMode,
  beginBatchContinuation: mockBeginBatchContinuation,
  endBatchContinuation: mockEndBatchContinuation,
  clearDraft: mockClearDraft,
  setLastAssignee: mockSetLastAssignee,
  hasDraft: () => !!(
    mockDraftStore.draft.manual.title ||
    mockDraftStore.draft.manual.description ||
    mockDraftStore.draft.agent.prompt ||
    Object.keys(mockDraftStore.draft.manual.propertyValues).length > 0 ||
    mockDraftStore.draft.shared.attachments.some((upload) =>
      upload.status === "uploaded" || upload.status === "uploading") ||
    // Every setter below rebuilds `draft`, so a changed reference means the
    // continuation was edited.
    (mockDraftStore.batchContinuationBaseline !== undefined &&
      mockDraftStore.draft !== mockDraftStore.batchContinuationBaseline)
  ),
};

const mockQuickCreateStore = {
  keepOpen: false,
  setKeepOpen: mockSetKeepOpen,
};

type ManualCreateField =
  | "status"
  | "priority"
  | "assignee"
  | "labels"
  | "project"
  | "due_date"
  | "start_date";

const DEFAULT_MANUAL_FIELDS: ManualCreateField[] = [
  "status",
  "priority",
  "assignee",
  "labels",
  "project",
];

const mockCreateSettingsStore = {
  manualCreateFields: DEFAULT_MANUAL_FIELDS as ManualCreateField[],
};

// The real handle mints an id when it inserts the placeholder and hands it to
// the uploader, which adopts it as the draft `clientUploadId`. Mocks must do
// the same or the two records drift apart only in tests.
let mockUploadIdSeq = 0;

// Mocked at the context module rather than the barrel so <AppLink> stays the
// real component and its click contract is what the test exercises.
vi.mock("../navigation/context", () => ({
  useNavigation: () => ({ push: mockPush }),
}));

vi.mock("@multica/core/paths", () => ({
  issueRouteRef: (issue: { id: string; identifier?: string | null }) => issue.identifier || issue.id,
  useCurrentWorkspace: () => ({ name: "Test Workspace" }),
  useWorkspacePaths: () => ({
    issueDetail: (id: string) => `/ws-test/issues/${id}`,
    settings: () => "/ws-test/settings",
  }),
}));

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-test",
}));

vi.mock("@multica/core/issues/queries", () => ({
  issueDetailOptions: (wsId: string, id: string) => ({
    queryKey: ["issues", wsId, "detail", id],
    queryFn: () => Promise.resolve(mockParentIssue.value),
  }),
  childIssuesOptions: (wsId: string, id: string) => ({
    queryKey: ["issues", wsId, "children", id],
    queryFn: () => Promise.resolve([]),
  }),
}));

// CreateRunHint's pre-trigger preview + actor-name lookup are exercised in
// their own suites; here we only need the create form to render without query
// infra, so stub them to the inert "no run will start" state.
vi.mock("../issues/hooks/use-issue-trigger-preview", () => ({
  useIssueTriggerPreview: () => ({
    triggers: [],
    totalCount: 0,
    isLoading: false,
  }),
}));

vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({ getActorName: () => "Agent" }),
}));

// CreateRunHint now renders an ActorAvatar for agent/squad assignees. This
// suite is about the create form, not the avatar (whose own workspace/presence/
// navigation hook tree is exercised elsewhere), so stub it inert.
vi.mock("../common/actor-avatar", () => ({
  ActorAvatar: () => null,
}));

vi.mock("@multica/core/issues/stores/draft-store", () => ({
  useIssueDraftStore: Object.assign(
    (selector?: (state: typeof mockDraftStore) => unknown) =>
      (selector ? selector(mockDraftStore) : mockDraftStore),
    { getState: () => mockDraftStore },
  ),
}));

vi.mock("@multica/core/issues/stores/quick-create-store", () => ({
  useQuickCreateStore: (selector?: (state: typeof mockQuickCreateStore) => unknown) =>
    (selector ? selector(mockQuickCreateStore) : mockQuickCreateStore),
}));

vi.mock("@multica/core/issues/stores/issue-create-settings-store", () => ({
  useIssueCreateSettingsStore: (
    selector?: (state: typeof mockCreateSettingsStore) => unknown,
  ) => (selector ? selector(mockCreateSettingsStore) : mockCreateSettingsStore),
}));

vi.mock("@multica/core/issues/mutations", () => ({
  useCreateIssue: () => ({ mutateAsync: mockCreateIssue }),
  useCreateCommentSubIssue: () => ({
    mutateAsync: ({ anchorCommentId, data }: {
      anchorCommentId: string;
      data: unknown;
    }) => mockCreateCommentSubIssue(anchorCommentId, data),
  }),
  useUpdateIssue: () => ({ mutate: vi.fn() }),
}));

vi.mock("@multica/core/labels", () => ({
  useAttachLabelToIssue: () => ({ mutateAsync: mockAttachLabel }),
}));

vi.mock("@multica/core/properties", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/properties")>();
  return {
    ...actual,
    useSetIssueProperty: () => ({
      mutateAsync: ({ issueId, propertyId, value }: {
        issueId: string;
        propertyId: string;
        value: string | number | boolean | string[];
      }) => mockSetIssueProperty(issueId, propertyId, value),
    }),
  };
});


// Hoisted ApiError class so both the vi.mock factory and the tests below
// can construct/instanceof-check the same identity. vi.mock is hoisted, so
// a normal `class` declaration above it would still be in the TDZ at mock
// evaluation time.
const { ApiError } = vi.hoisted(() => {
  class ApiErrorImpl extends Error {
    readonly status: number;
    readonly statusText: string;
    readonly body?: unknown;
    constructor(message: string, status: number, statusText: string, body?: unknown) {
      super(message);
      this.name = "ApiError";
      this.status = status;
      this.statusText = statusText;
      this.body = body;
    }
  }
  return { ApiError: ApiErrorImpl };
});

vi.mock("@multica/core/api", async () => {
  // Pull real `parseWithFallback` + `DuplicateIssueErrorBodySchema` from the
  // schema modules so the drift-fallback branch in create-issue.tsx runs the
  // actual validation logic (not a stub). Only `ApiError` is local — the
  // component imports it from this module and the cross-realm `instanceof`
  // check requires a single class identity.
  const { parseWithFallback } = await vi.importActual<typeof import("@multica/core/api/schema")>(
    "@multica/core/api/schema",
  );
  const { DuplicateIssueErrorBodySchema } = await vi.importActual<
    typeof import("@multica/core/api/schemas")
  >("@multica/core/api/schemas");
  return {
    api: {
      createCommentSubIssue: mockCreateCommentSubIssue,
      listProperties: mockListProperties,
      setIssueProperty: mockSetIssueProperty,
      uploadFile: mockApiUploadFile,
    },
    ApiError,
    parseWithFallback,
    DuplicateIssueErrorBodySchema,
  };
});

vi.mock("../editor", async () => {
  // Real submit gate (pure React) driven by the mock editor's
  // `hasActiveUploads` / `onUploadingChange`.
  const uploadGate = await vi.importActual<typeof import("../editor/use-upload-gate")>(
    "../editor/use-upload-gate",
  );
  const composer = await vi.importActual<typeof import("../editor/use-composer-submit")>(
    "../editor/use-composer-submit",
  );
  const ContentEditor = forwardRef(({ defaultValue, onUpdate, onSubmit, onUploadFile, onUploadingChange, placeholder, attachments }: any, ref: any) => {
    const valueRef = useRef(defaultValue || "");
    const [value, setValue] = useState(defaultValue || "");
    // Mirrors the real editor's `uploading` node attrs: the placeholder is in
    // the doc from before the await until the upload settles, and the host
    // hears about it through onUploadingChange.
    const inFlightRef = useRef(0);
    useImperativeHandle(ref, () => ({
      getMarkdown: () => valueRef.current,
      clearContent: () => {
        valueRef.current = "";
        setValue("");
      },
      uploadFile: async (file: File) => {
        inFlightRef.current += 1;
        if (inFlightRef.current === 1) onUploadingChange?.(true);
        try {
          return await onUploadFile?.(file, `mock-upload-${++mockUploadIdSeq}`);
        } finally {
          inFlightRef.current -= 1;
          if (inFlightRef.current === 0) onUploadingChange?.(false);
        }
      },
      insertText: (text: string) => {
        valueRef.current += text;
        setValue(valueRef.current);
        onUpdate?.(valueRef.current);
        return true;
      },
      hasActiveUploads: () => inFlightRef.current > 0,
      // Placeholder rebuild contract: the real handle draws a card for an
      // upload the document is not showing and reports whether it landed.
      // Mocks track ids only — no document to draw into.
      insertUploadPlaceholder: () => true,
      settleUploadPlaceholder: () => false,
    }));
    return (
      <>
        <textarea
          value={value}
          placeholder={placeholder}
          data-attachments-count={attachments?.length ?? 0}
          onChange={(e) => {
            valueRef.current = e.target.value;
            setValue(e.target.value);
            onUpdate?.(e.target.value);
          }}
          // Stands in for createSubmitShortcutExtension with the default
          // `send` binding (Mod+Enter). Plain Enter stays a newline.
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") onSubmit?.();
          }}
        />
      </>
    );
  });
  ContentEditor.displayName = "ContentEditor";

  // Mirrors the real split: plain Enter is the keymap's `onSubmit` path, the
  // configured `send` chord (default Mod+Enter) is `onSubmitShortcut`. The
  // real component never routes plain Enter to onSubmitShortcut.
  const TitleEditor = forwardRef(
    ({ defaultValue, placeholder, onChange, onSubmit, onSubmitShortcut }: any, ref: any) => {
      const [value, setValue] = useState(defaultValue || "");
      const inputRef = useRef<HTMLInputElement>(null);
      useImperativeHandle(ref, () => ({
        getText: () => value,
        focus: () => inputRef.current?.focus(),
        focusAtCoords: () => inputRef.current?.focus(),
      }));
      return (
        <input
          ref={inputRef}
          value={value}
          placeholder={placeholder}
          onChange={(e) => {
            setValue(e.target.value);
            onChange?.(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            if (e.metaKey || e.ctrlKey) onSubmitShortcut?.();
            else onSubmit?.();
          }}
        />
      );
    },
  );
  TitleEditor.displayName = "TitleEditor";

  return {
    ...uploadGate,
    ...composer,
    useFileDropZone: () => ({ isDragOver: false, dropZoneProps: {} }),
    FileDropOverlay: () => null,
    ContentEditor,
    TitleEditor,
  };
});

vi.mock("../issues/components", () => ({
  StatusIcon: ({ status }: { status: string }) => <span data-testid="status-icon">{status}</span>,
  StatusPicker: () => <div data-testid="status-picker" />,
  // Surface onUpdate so tests can drive a field-only edit (priority is not
  // part of the draft's recoverable content).
  PriorityPicker: ({ onUpdate }: { onUpdate: (u: { priority: string }) => void }) => (
    <div data-testid="priority-picker" onClick={() => onUpdate({ priority: "high" })} />
  ),
  StagePicker: () => <div data-testid="stage-picker" />,
  // Surface onUpdate so tests can drive manual picks.
  AssigneePicker: ({ onUpdate, recordPicks }: {
    onUpdate: (u: { assignee_type: string; assignee_id: string }) => void;
    recordPicks?: boolean;
  }) => {
    assigneePickerProps.recordPicks = recordPicks;
    return (
      <div data-testid="assignee-picker">
        <button type="button" onClick={() => onUpdate({ assignee_type: "member", assignee_id: "alice" })}>pick alice</button>
        <button type="button" onClick={() => onUpdate({ assignee_type: "agent", assignee_id: "bot" })}>pick bot</button>
      </div>
    );
  },
  // Surface open/onOpenChange so tests can assert progressive-disclosure
  // behavior (mounted only when the user has opted in or has a value).
  StartDatePicker: ({ open, onOpenChange }: { open?: boolean; onOpenChange?: (v: boolean) => void }) => (
    <div
      data-testid="start-date-picker"
      data-open={open ? "true" : "false"}
      onClick={() => onOpenChange?.(false)}
    />
  ),
  // Due date now shares the start-date overflow pattern, so surface
  // open/onOpenChange to assert it too.
  DueDatePicker: ({ open, onOpenChange }: { open?: boolean; onOpenChange?: (v: boolean) => void }) => (
    <div
      data-testid="due-date-picker"
      data-open={open ? "true" : "false"}
      onClick={() => onOpenChange?.(false)}
    />
  ),
  // Labels can now be hidden via Settings → Preferences → Issue creation and revealed from the
  // overflow, so surface open/onOpenChange like the date pickers.
  LabelPicker: ({ open, onOpenChange }: { open?: boolean; onOpenChange?: (v: boolean) => void }) => (
    <div
      data-testid="label-picker"
      data-open={open ? "true" : "false"}
      onClick={() => onOpenChange?.(false)}
    />
  ),
}));

vi.mock("../issues/components/pickers/assignee-picker", () => ({
  useRecordAssigneePick: () => mockRecordAssigneePick,
}));

vi.mock("../issues/components/pickers/custom-property-picker", () => ({
  CustomPropertyValueInput: ({ property, onChange, open }: any) => (
    <button
      type="button"
      aria-label={`Edit ${property.name}`}
      data-open={open ? "true" : "false"}
      onClick={() => onChange("option-enterprise")}
    >
      {property.name}
    </button>
  ),
  CustomPropertyValueDisplay: ({ value }: any) => <span>{String(value)}</span>,
}));

vi.mock("../projects/components/project-picker", () => ({
  ProjectPicker: ({ projectId, onUpdate }: any) => (
    <button
      type="button"
      data-testid="project-picker"
      data-project-id={projectId ?? "none"}
      onClick={() => onUpdate({ project_id: "proj-1" })}
    >
      Project {projectId ?? "none"}
    </button>
  ),
}));

vi.mock("@multica/ui/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div data-testid="dialog-root">{children}</div>,
  DialogContent: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  DialogTitle: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

vi.mock("@multica/ui/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ render }: { render: React.ReactNode }) => <>{render}</>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  // `render` mirrors Base UI: an item can BE another element (an <AppLink>).
  // The real Item gives that element role="button", which is what the queries
  // below match on.
  DropdownMenuItem: ({
    children,
    onClick,
    render,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
    render?: ReactElement<{ role?: string; children?: ReactNode }>;
  }) =>
    render ? (
      cloneElement(render, { role: "button" }, children)
    ) : (
      <button type="button" onClick={onClick}>{children}</button>
    ),
  DropdownMenuSeparator: () => null,
  DropdownMenuSub: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuSubTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuSubContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("./issue-picker-modal", () => ({
  IssuePickerModal: () => null,
}));

vi.mock("@multica/ui/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render }: { render: React.ReactNode }) => <>{render}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@multica/ui/components/ui/button", () => ({
  Button: ({
    children,
    disabled,
    onClick,
    type = "button",
    ...rest
  }: {
    children: React.ReactNode;
    disabled?: boolean;
    onClick?: () => void;
    type?: "button" | "submit" | "reset";
    // The real Button spreads the rest onto the element; forwarding them keeps
    // accessibility props (aria-busy / aria-disabled) assertable here.
    [key: string]: unknown;
  }) => (
    <button type={type} disabled={disabled} onClick={onClick} {...rest}>
      {children}
    </button>
  ),
}));

vi.mock("@multica/ui/components/ui/switch", () => ({
  Switch: ({
    checked,
    onCheckedChange,
  }: {
    checked: boolean;
    onCheckedChange: (v: boolean) => void;
  }) => (
    <input
      aria-label="Create another"
      type="checkbox"
      checked={checked}
      onChange={(e) => onCheckedChange(e.target.checked)}
    />
  ),
}));

vi.mock("@multica/ui/components/common/file-upload-button", () => ({
  FileUploadButton: ({ onSelect, size }: { onSelect: (file: File) => void; size?: string }) => (
    <button type="button" data-size={size} onClick={() => onSelect(new File(["test"], "test.txt"))}>
      Upload file
    </button>
  ),
}));

vi.mock("@multica/ui/lib/utils", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));

vi.mock("sonner", () => ({
  toast: {
    custom: mockToastCustom,
    dismiss: mockToastDismiss,
    error: mockToastError,
  },
}));

import { CreateIssueModal } from "./create-issue";

function renderModal(element: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <I18nWrapper>
      <QueryClientProvider client={qc}>{element}</QueryClientProvider>
    </I18nWrapper>,
  );
}

describe("CreateIssueModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockParentIssue.value = null;
    mockQuickCreateStore.keepOpen = false;
    mockCreateSettingsStore.manualCreateFields = DEFAULT_MANUAL_FIELDS;
    mockSetKeepOpen.mockImplementation((v: boolean) => {
      mockQuickCreateStore.keepOpen = v;
    });
    // Reset the unified draft mock so per-test seeding (assignee, project, …)
    // doesn't leak into the next test in the suite.
    mockDraftStore.draft = emptyIssueDraft();
    mockDraftStore.lastAssigneeType = undefined;
    mockDraftStore.lastAssigneeId = undefined;
    mockDraftStore.batchContinuationBaseline = undefined;
    mockSetLastAssignee.mockImplementation((type, id) => {
      mockDraftStore.lastAssigneeType = type;
      mockDraftStore.lastAssigneeId = id;
    });
    // Each write rebuilds `draft`, matching the real store — the keep-open
    // baseline is held by reference and must not see later edits.
    mockSetShared.mockImplementation((patch: Partial<typeof mockDraftStore.draft.shared>) => {
      mockDraftStore.draft = {
        ...mockDraftStore.draft,
        shared: { ...mockDraftStore.draft.shared, ...patch },
      };
    });
    mockSetManual.mockImplementation((patch: Partial<typeof mockDraftStore.draft.manual>) => {
      mockDraftStore.draft = {
        ...mockDraftStore.draft,
        manual: { ...mockDraftStore.draft.manual, ...patch },
      };
    });
    mockSetAgent.mockImplementation((patch: Partial<typeof mockDraftStore.draft.agent>) => {
      mockDraftStore.draft = {
        ...mockDraftStore.draft,
        agent: { ...mockDraftStore.draft.agent, ...patch },
      };
    });
    mockBeginBatchContinuation.mockImplementation(() => {
      mockDraftStore.batchContinuationBaseline = mockDraftStore.draft;
    });
    const resetMockDraft = () => {
      const next = emptyIssueDraft();
      next.manual.assigneeType = mockDraftStore.lastAssigneeType;
      next.manual.assigneeId = mockDraftStore.lastAssigneeId;
      mockDraftStore.draft = next;
      mockDraftStore.batchContinuationBaseline = undefined;
    };
    mockClearDraft.mockImplementation(resetMockDraft);
    // Mirrors the store's close-time cleanup: nothing to end without a live
    // continuation snapshot (a source-context close restored the ordinary
    // draft), a continuation whose manual form is still what the reset wrote
    // loses only the status the batch inherited, and one the user actually
    // edited closes as it is — inherited status included. The agent slot and
    // `activeMode` stay out of the comparison: a mode switch is not an edit.
    mockEndBatchContinuation.mockImplementation(() => {
      const baseline = mockDraftStore.batchContinuationBaseline;
      if (!baseline) return;
      const { draft } = mockDraftStore;
      const unchanged =
        JSON.stringify({ shared: draft.shared, manual: draft.manual }) ===
        JSON.stringify({ shared: baseline.shared, manual: baseline.manual });
      if (unchanged) {
        mockDraftStore.draft = {
          ...draft,
          manual: { ...draft.manual, status: "todo" },
        };
      }
      mockDraftStore.batchContinuationBaseline = undefined;
    });
    mockApiUploadFile.mockResolvedValue({
      id: "11111111-2222-3333-4444-555555555555",
      workspace_id: "ws-test",
      issue_id: null,
      comment_id: null,
      chat_session_id: null,
      chat_message_id: null,
      uploader_type: "member",
      uploader_id: "user-1",
      filename: "shot.png",
      url: "https://cdn.example.test/shot.png",
      download_url: "https://cdn.example.test/shot.png?Signature=fresh",
      markdown_url: "https://multica-api.copilothub.ai/api/attachments/11111111-2222-3333-4444-555555555555/download",
      content_type: "image/png",
      size_bytes: 123,
      created_at: "2026-06-12T00:00:00Z",
    });
    mockCreateIssue.mockResolvedValue({
      id: "issue-123",
      identifier: "TES-123",
      title: "Ship create issue regression coverage",
      status: "todo",
      // Current backend echoes the attached labels, so the create flow skips
      // the legacy per-label attach fallback. Empty is enough — what matters
      // is that the field is present (not undefined).
      labels: [],
    });
    mockCreateCommentSubIssue.mockResolvedValue({
      id: "issue-source-child",
      identifier: "TES-124",
      title: "Create from source comment",
      status: "todo",
      labels: [],
    });
    mockAttachLabel.mockResolvedValue({ labels: [] });
    mockListProperties.mockResolvedValue({
      properties: [
        {
          id: "property-tier",
          workspace_id: "ws-test",
          name: "Customer tier",
          type: "select",
          config: {
            options: [
              { id: "option-enterprise", name: "Enterprise", color: "#3b82f6" },
            ],
          },
          position: 0,
          archived: false,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
      total: 1,
    });
    mockSetIssueProperty.mockResolvedValue({
      properties: { "property-tier": "option-enterprise" },
    });
  });

  it("creates with drafted blockers through the ordinary submit flow", async () => {
    mockDraftStore.draft.manual.blocked_by = ["blocker-z", "blocker-a"];
    const onClose = vi.fn();
    renderModal(<CreateIssueModal onClose={onClose} />);
    fireEvent.change(screen.getByPlaceholderText("Issue title"), { target: { value: "Blocked issue" } });
    await userEvent.setup().click(screen.getByRole("button", { name: "Create issue" }));
    await waitFor(() => expect(mockCreateIssue).toHaveBeenCalledTimes(1));
    expect(mockCreateIssue.mock.calls[0]?.[0]).toMatchObject({ blocked_by: ["blocker-a", "blocker-z"] });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("clears drafted blockers after create another", async () => {
    mockQuickCreateStore.keepOpen = true;
    mockDraftStore.draft.manual.blocked_by = ["blocker-a"];
    renderModal(<CreateIssueModal onClose={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText("Issue title"), { target: { value: "First" } });
    await userEvent.setup().click(screen.getByRole("button", { name: "Create issue" }));
    await waitFor(() => expect(screen.getByPlaceholderText("Issue title")).toHaveValue(""));
    fireEvent.change(screen.getByPlaceholderText("Issue title"), { target: { value: "Second" } });
    await userEvent.setup().click(screen.getByRole("button", { name: "Create issue" }));
    await waitFor(() => expect(mockCreateIssue).toHaveBeenCalledTimes(2));
    expect(mockCreateIssue.mock.calls[1]?.[0]).not.toHaveProperty("blocked_by");
  });

});
