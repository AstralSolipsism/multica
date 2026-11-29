import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { Agent, ChatPendingTask, ChatSession, Project } from "@multica/core/types";

interface QueuedRestore {
  id: string;
  content: string;
  attachments?: unknown[];
  sessionId: string;
}

const h = vi.hoisted(() => {
  const store = {
    activeSessionId: null as string | null,
    selectedAgentId: null as string | null,
    selectedProjectId: null as string | null,
    setActiveSession: vi.fn((id: string | null) => { store.activeSessionId = id; }),
    setSelectedAgentId: vi.fn((id: string | null) => { store.selectedAgentId = id; }),
    setSelectedProjectId: vi.fn((id: string | null) => { store.selectedProjectId = id; }),
    appliedDraftRestoreIds: [] as string[],
    markDraftRestoreApplied: vi.fn((id: string) => {
      if (!store.appliedDraftRestoreIds.includes(id)) {
        store.appliedDraftRestoreIds = [...store.appliedDraftRestoreIds, id];
      }
    }),
    forgetDraftRestoreApplied: vi.fn((id: string) => {
      store.appliedDraftRestoreIds = store.appliedDraftRestoreIds.filter((x) => x !== id);
    }),
    pendingSendRestores: {} as Record<string, QueuedRestore[]>,
    enqueuePendingSendRestore: vi.fn((restore: QueuedRestore) => {
      const existing = store.pendingSendRestores[restore.sessionId] ?? [];
      if (existing.some((queued) => queued.id === restore.id)) return;
      store.pendingSendRestores = {
        ...store.pendingSendRestores,
        [restore.sessionId]: [...existing, restore],
      };
    }),
    dequeuePendingSendRestore: vi.fn((sessionId: string, restoreId: string) => {
      const existing = store.pendingSendRestores[sessionId] ?? [];
      const remaining = existing.filter((queued) => queued.id !== restoreId);
      const next = { ...store.pendingSendRestores };
      if (remaining.length > 0) next[sessionId] = remaining;
      else delete next[sessionId];
      store.pendingSendRestores = next;
    }),
  };
  return {
    store,
    queryClient: {
      getQueryData: vi.fn(),
      setQueryData: vi.fn(),
      invalidateQueries: vi.fn(),
      cancelQueries: vi.fn(),
    },
    archivedMutate: vi.fn(),
    markReadMutate: vi.fn(),
    createSessionMutate: vi.fn(async () => ({ id: "new-session" })),
    appForeground: { value: true },
    consumeRestoreMutate: vi.fn(),
    setProjectMutate: vi.fn(),
    removeFromCaches: vi.fn(),
    sessions: [] as ChatSession[],
    agents: [] as Agent[],
    projects: [] as Project[],
    pendingTask: null as ChatPendingTask | null,
    messagesQueryEnabled: undefined as boolean | undefined,
    draftRestores: null as
      | { restores: { id: string; chat_session_id: string; content: string }[] }
      | null,
  };
});

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/platform", () => ({ getCurrentWsId: () => "ws-1" }));
vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) =>
    selector({ user: { id: "user-1" } }),
}));
vi.mock("@multica/core/workspace/queries", () => ({
  agentListOptions: () => ({ queryKey: ["agents"] }),
  memberListOptions: () => ({ queryKey: ["members"] }),
}));
vi.mock("@multica/core/projects/queries", () => ({
  projectListOptions: () => ({ queryKey: ["projects"] }),
}));
vi.mock("../../issues/components/pickers/assignee-picker", () => ({
  canAssignAgent: () => true,
}));
vi.mock("@multica/core/api", () => ({
  ApiError: class ApiError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  },
  api: {
    sendChatMessage: vi.fn(),
    cancelTaskById: vi.fn(),
    clearQueuedChatTasks: vi.fn(),
    prioritizeQueuedChatTask: vi.fn(),
  },
  dispatchReasonCode: () => undefined,
}));
vi.mock("@multica/core/agents", () => ({
  isAgentRuntimeBound: (agent: { runtime_id: string; runtime_bound?: boolean }) =>
    agent.runtime_bound !== false && agent.runtime_id.length > 0,
  useAgentPresenceDetail: () => ({ availability: "online" }),
  useWorkspaceAgentAvailability: () => "available",
}));
vi.mock("@multica/core/hooks/use-file-upload", () => ({
  useFileUpload: () => ({ uploadWithToast: vi.fn() }),
}));
vi.mock("@multica/core/chat/mutations", () => ({
  useCreateChatSession: () => ({ mutateAsync: h.createSessionMutate }),
  useMarkChatSessionRead: () => ({ mutate: h.markReadMutate }),
  useSetChatSessionArchived: () => ({ mutate: h.archivedMutate }),
  useSetChatSessionProject: () => ({ mutate: h.setProjectMutate, isPending: false }),
  useConsumeChatDraftRestore: () => ({ mutate: h.consumeRestoreMutate }),
}));
vi.mock("../../common/use-app-foreground", () => ({
  useAppForeground: () => h.appForeground.value,
}));
vi.mock("@multica/core/chat", () => ({
  useChatStore: Object.assign(
    (selector: (state: typeof h.store) => unknown) => selector(h.store),
    { getState: () => h.store },
  ),
}));
vi.mock("@multica/core/realtime", () => ({
  removeChatMessageFromCaches: h.removeFromCaches,
}));
vi.mock("@multica/core/logger", async (importOriginal) => ({
  ...await importOriginal<typeof import("@multica/core/logger")>(),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../i18n", () => ({ useT: () => ({ t: () => "x" }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useQuery: (options: { queryKey?: unknown[] }) => {
      const key = options.queryKey ?? [];
      if (key.includes("agents")) return { data: h.agents };
      if (key.includes("members")) return { data: [{ user_id: "user-1", role: "admin" }] };
      if (key.includes("runtimes")) return { data: [] };
      if (key.includes("sessions")) return { data: h.sessions, isSuccess: true };
      if (key.includes("projects")) return { data: h.projects, isSuccess: true };
      if (key.includes("pending-task")) return { data: h.pendingTask };
      if (key.includes("draft-restores")) return { data: h.draftRestores };
      return { data: null };
    },
    useInfiniteQuery: (options: { enabled?: boolean }) => {
      h.messagesQueryEnabled = options.enabled;
      return {
        data: undefined,
        isLoading: false,
        fetchNextPage: vi.fn(),
        hasNextPage: false,
        isFetchingNextPage: false,
      };
    },
    useQueryClient: () => h.queryClient,
  };
});

import { useChatController } from "./use-chat-controller";
import { api } from "@multica/core/api";

const agentA = {
  id: "agent-a",
  name: "Alpha",
  runtime_id: "runtime-a",
  runtime_bound: true,
} as unknown as Agent;
const sA = {
  id: "sA",
  agent_id: "agent-a",
  workspace_id: "ws-1",
  creator_id: "user-1",
  title: "Chat sA",
  status: "active",
  has_unread: false,
  unread_count: 0,
  last_message: null,
  pinned: false,
  created_at: new Date(0).toISOString(),
  updated_at: "2026-07-08T03:00:00Z",
} as ChatSession;

describe("useChatController Labrastro sends", () => {
  beforeEach(() => {
    h.store.activeSessionId = null;
    h.store.selectedAgentId = null;
    h.store.selectedProjectId = null;
    h.sessions = [];
    h.agents = [];
    h.projects = [];
    h.pendingTask = null;
    h.draftRestores = null;
    h.appForeground.value = true;
    h.store.setActiveSession.mockClear();
    h.createSessionMutate.mockClear();
    h.createSessionMutate.mockResolvedValue({ id: "new-session" });
    vi.mocked(api.sendChatMessage).mockClear();
    vi.mocked(api.sendChatMessage).mockResolvedValue({
      message_id: "msg-1",
      task_id: "task-1",
      created_at: new Date(0).toISOString(),
    });
  });

  function sendFrom(activeSessionId: string | null, whileSending?: () => void) {
    h.store.activeSessionId = activeSessionId;
    h.store.selectedAgentId = "agent-a";
    h.sessions = [sA];
    h.agents = [agentA];
    const { result } = renderHook(() => useChatController());
    h.store.setActiveSession.mockClear();
    const commitInput = vi.fn();
    return {
      followResumeNonce: () => result.current.resumeFollowNonce,
      send: () => act(async () => {
        const pending = result.current.handleSend("hello", undefined, commitInput);
        whileSending?.();
        await pending;
      }),
    };
  }

  it("retries a lost first-send response with the same session and submission id", async () => {
    h.store.activeSessionId = null;
    h.store.selectedAgentId = "agent-a";
    h.sessions = [];
    h.agents = [agentA];
    vi.mocked(api.sendChatMessage).mockRejectedValueOnce(new Error("response lost"));
    const { result } = renderHook(() => useChatController());
    const attempt = { submissionId: "stable-submission-id", sessionId: undefined as string | undefined };
    await act(async () => {
      expect(await result.current.handleSend("hello", undefined, vi.fn(), [], attempt)).toBe(false);
    });
    expect(attempt.sessionId).toBe("new-session");
    await act(async () => {
      expect(await result.current.handleSend("hello", undefined, vi.fn(), [], attempt)).toBe(true);
    });
    expect(h.createSessionMutate).toHaveBeenCalledTimes(1);
    expect(api.sendChatMessage).toHaveBeenNthCalledWith(1, "new-session", "hello", undefined, "stable-submission-id");
    expect(api.sendChatMessage).toHaveBeenNthCalledWith(2, "new-session", "hello", undefined, "stable-submission-id");
  });

  it("bumps the follow-resume nonce when the send's session stays in view", async () => {
    const { send, followResumeNonce } = sendFrom("sA");
    expect(followResumeNonce()).toBe(0);
    await send();
    expect(followResumeNonce()).toBe(1);
  });

  it("keeps the follow alone when the user navigated to another session mid-send", async () => {
    const { send, followResumeNonce } = sendFrom(null, () => {
      h.store.activeSessionId = "sB";
    });
    await send();
    expect(followResumeNonce()).toBe(0);
  });
});
