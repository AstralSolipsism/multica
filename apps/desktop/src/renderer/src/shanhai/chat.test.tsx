import type { ReactNode } from "react";
import type * as ReactQuery from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, ChatSession, User } from "@multica/core/types";
import { useVoiceSettingsStore } from "@multica/core/voice";
import {
  createShortcutChord,
  getShortcut,
  shortcutMatchesEvent,
} from "@multica/core/shortcuts";
import type { ChatController, ChatInput, ChatThreadList } from "@multica/views/chat";
import { ShanhaiLockedChat } from "./chat";
import { ShanhaiLogin, ShanhaiStandby } from "./shell";

const state = vi.hoisted(() => ({
  controller: {} as Record<string, unknown>,
  inputProps: null as Record<string, unknown> | null,
  threadListProps: null as Record<string, unknown> | null,
  setSelectedAgentId: vi.fn(),
  setSelectedProjectId: vi.fn(),
  setActiveSession: vi.fn(),
}));

vi.mock("@multica/views/auth", () => ({
  LoginPage: () => <div>LOGIN COMPONENT</div>,
}));

vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: () => ({ data: { tasks: [] } }),
  };
});

vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (value: { logout: () => void }) => unknown) =>
    selector({ logout: vi.fn() }),
}));

vi.mock("@multica/core/chat", () => ({
  useChatStore: Object.assign(() => null, {
    getState: () => ({
      setSelectedAgentId: state.setSelectedAgentId,
      setSelectedProjectId: state.setSelectedProjectId,
      setActiveSession: state.setActiveSession,
    }),
  }),
}));

vi.mock("@multica/views/chat", () => ({
  useChatController: () => state.controller,
  ChatInput: (props: React.ComponentProps<typeof ChatInput>) => {
    state.inputProps = props as unknown as Record<string, unknown>;
    return <div>INPUT COMPONENT</div>;
  },
  ChatThreadList: (props: React.ComponentProps<typeof ChatThreadList>) => {
    state.threadListProps = props as unknown as Record<string, unknown>;
    return (
      <div>
        {props.sessions.map((session) => (
          <div key={session.id}>
            <button onClick={() => props.onSelectSession(session)}>
              {session.title}
            </button>
            <button onClick={() => props.onArchive(session)}>
              归档 {session.title}
            </button>
          </div>
        ))}
      </div>
    );
  },
  useChatSessionPrefetch: () => vi.fn(),
  ChatMessageList: () => (
    <div>
      <code>图纸 73040-026 / -X212:13</code>
      <code>GHCX EVENTIN_3.ghcx</code>
      <code>普通代码</code>
    </div>
  ),
  ChatMessageSkeleton: () => null,
  ChatQueue: () => null,
  ChatReplyActionsProvider: ({ children }: { children: ReactNode }) => children,
}));

const agent = { id: "target", name: "产品经理", archived_at: null } as Agent;
const user = { id: "user", email: "lead@example.com" } as User;

function makeSession(
  overrides: Partial<ChatSession> & Pick<ChatSession, "id">,
): ChatSession {
  return {
    workspace_id: "ws-1",
    agent_id: agent.id,
    creator_id: user.id,
    title: `会话 ${overrides.id}`,
    status: "active",
    has_unread: false,
    unread_count: 0,
    last_message: null,
    pinned: false,
    created_at: "2026-12-11T08:00:00Z",
    updated_at: "2026-12-11T08:00:00Z",
    ...overrides,
  };
}

function controller(
  running = false,
): ChatController {
  return {
    wsId: "ws-1",
    sessions: [],
    agentsSettled: true,
    agentContextError: false,
    retryAgentContext: vi.fn(async () => undefined),
    activeAgent: agent,
    isAgentAccessRevoked: false,
    pendingTaskId: running ? "task-1" : null,
    pendingTask: running
      ? {
          status: "running",
          queued_tasks: [],
          supports_queue: false,
          can_supplement: false,
        }
      : null,
    handleStartNewChat: vi.fn(),
    handleSelectSession: vi.fn(),
    archiveSession: vi.fn(),
    advanceSelectionAfterArchive: vi.fn(),
    handleStop: vi.fn(async () => true),
    isSessionArchived: false,
    isAgentArchived: false,
    isAgentRuntimeBound: true,
    availability: "online",
    handleSend: vi.fn(),
    showSkeleton: false,
    hasMessages: false,
    messages: [],
    activeSessionId: null,
    hasOlderMessages: false,
    isFetchingOlderMessages: false,
    fetchOlderMessages: vi.fn(),
    resumeFollowNonce: 0,
    handleSendQueuedTaskNow: vi.fn(),
    handleEditQueuedTask: vi.fn(),
    handleRemoveQueuedTask: vi.fn(),
    handleClearQueuedTasks: vi.fn(),
    uploadEnabled: true,
    restoreDraftRequest: null,
    conversationStarterRequest: null,
    handleConversationStarterApplied: vi.fn(),
    draftInsertRequest: null,
    handleDraftInsertApplied: vi.fn(),
    handleRestoreDraftApplied: vi.fn(),
    focusInputRequest: 0,
  } as unknown as ChatController;
}

beforeEach(() => {
  state.controller = controller();
  state.inputProps = null;
  state.threadListProps = null;
  useVoiceSettingsStore.setState({ enabled: false });
  localStorage.removeItem("multica_voice_input");
  vi.clearAllMocks();
});

describe("Shanhai chat contract", () => {
  it("renders the formal slogan on both login and standby without the old copy", () => {
    render(<><ShanhaiLogin /><ShanhaiStandby /></>);

    expect(screen.getAllByText("山海为脉 智驭西东")).toHaveLength(2);
    const legacySlogan = ["以人工智能融合机理", "知识", "数据"].join(" · ");
    expect(document.body.textContent).not.toContain(legacySlogan);
  });

  it("opens the session drawer on demand with only the locked channel's sessions", async () => {
    const own = makeSession({ id: "own", title: "山海链路核验", unread_count: 2 });
    const other = makeSession({ id: "other", agent_id: "other-agent", title: "其他智能体会话" });
    state.controller = { ...controller(), sessions: [own, other] };
    render(<ShanhaiLockedChat agent={agent} user={user} />);

    expect(screen.queryByRole("dialog", { name: /历史会话/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "会话" }));

    expect(await screen.findByRole("dialog", { name: /历史会话/ })).toBeInTheDocument();
    expect(state.threadListProps).toMatchObject({
      sessions: [own],
      showAgentIdentity: false,
      allowExternalNavigation: false,
      archiveEntryPosition: "bottom",
    });
    expect(screen.getByRole("button", { name: "山海链路核验" })).toBeInTheDocument();
    expect(screen.queryByText("其他智能体会话")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("产品经理");
    expect(document.body.textContent).not.toContain("复制链接");
  });

  it("selects a history session and closes the drawer", async () => {
    const own = makeSession({ id: "own" });
    state.controller = { ...controller(), sessions: [own] };
    render(<ShanhaiLockedChat agent={agent} user={user} />);

    fireEvent.click(screen.getByRole("button", { name: "会话" }));
    fireEvent.click(await screen.findByRole("button", { name: "会话 own" }));

    expect(state.controller.handleSelectSession).toHaveBeenCalledExactlyOnceWith(own);
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /历史会话/ })).not.toBeInTheDocument();
    });
  });

  it("archives the last active channel session into a locked new-chat standby", async () => {
    const own = makeSession({ id: "own" });
    const other = makeSession({ id: "other", agent_id: "other-agent" });
    state.controller = {
      ...controller(),
      sessions: [own, other],
      activeSessionId: own.id,
    };
    render(<ShanhaiLockedChat agent={agent} user={user} />);

    fireEvent.click(screen.getByRole("button", { name: "会话" }));
    fireEvent.click(await screen.findByRole("button", { name: "归档 会话 own" }));

    expect(state.controller.archiveSession).toHaveBeenCalledExactlyOnceWith("own");
    expect(state.controller.handleStartNewChat).toHaveBeenCalledExactlyOnceWith(agent);
    expect(state.controller.handleSelectSession).not.toHaveBeenCalled();
    expect(state.controller.advanceSelectionAfterArchive).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "会话" })).toHaveAttribute("aria-expanded", "false");
  });

  it("locks selection and maps the composer to 山海 without project controls or backend identity leakage", () => {
    render(<ShanhaiLockedChat agent={agent} user={user} />);

    expect(state.setSelectedAgentId).toHaveBeenCalledWith("target");
    expect(state.setSelectedProjectId).toHaveBeenCalledWith(null);
    expect(state.setActiveSession).toHaveBeenCalledWith(null);
    expect(screen.getByText("INPUT COMPONENT")).toBeInTheDocument();
    expect(state.inputProps).toMatchObject({
      agentName: "山海",
      placeholder: "输入指令或问题… [ENTER 发送 / SHIFT+ENTER 换行]",
      disableMentions: true,
    });
    expect(state.inputProps?.projects).toBeUndefined();
    expect(state.inputProps?.onProjectChange).toBeUndefined();
    expect(document.body.textContent).not.toContain("产品经理");
  });

  it("enables voice for a fresh profile without overriding an explicit later choice", () => {
    const first = render(<ShanhaiLockedChat agent={agent} user={user} />);
    expect(useVoiceSettingsStore.getState().enabled).toBe(true);
    first.unmount();

    useVoiceSettingsStore.getState().update({ enabled: false });
    render(<ShanhaiLockedChat agent={agent} user={user} />);
    expect(useVoiceSettingsStore.getState().enabled).toBe(false);
  });

  it("configures Enter to send while leaving Shift+Enter to the editor newline", () => {
    render(<ShanhaiLockedChat agent={agent} user={user} />);

    const chord = getShortcut("send");
    expect(chord).toEqual(createShortcutChord("Enter"));
    expect(
      shortcutMatchesEvent(chord, new KeyboardEvent("keydown", { key: "Enter" })),
    ).toBe(true);
    expect(
      shortcutMatchesEvent(
        chord,
        new KeyboardEvent("keydown", { key: "Enter", shiftKey: true }),
      ),
    ).toBe(false);
  });

  it("offers retry when member permissions fail instead of blocking forever", () => {
    state.controller = {
      ...controller(),
      agentsSettled: false,
      agentContextError: true,
    };
    render(<ShanhaiLockedChat agent={agent} user={user} />);

    expect(screen.getByText("山海中枢信息暂时无法同步")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新连接" }));
    expect(state.controller.retryAgentContext).toHaveBeenCalledOnce();
  });

  it("requires confirmation before stopping a running reply and starting fresh", async () => {
    state.controller = controller(true);
    render(<ShanhaiLockedChat agent={agent} user={user} />);

    fireEvent.click(screen.getByRole("button", { name: /新建会话/ }));
    expect(screen.getByRole("dialog", { name: "新建会话确认" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "停止并新建" }));

    await waitFor(() => {
      expect(state.controller.handleStop).toHaveBeenCalledOnce();
      expect(state.controller.handleStartNewChat).toHaveBeenCalledWith(agent);
    });
  });

  it("keeps the original session and offers retry when stop is not confirmed", async () => {
    state.controller = {
      ...controller(true),
      activeSessionId: "session-1",
      hasMessages: true,
      handleStop: vi.fn(async () => false),
    };
    render(<ShanhaiLockedChat agent={agent} user={user} />);

    fireEvent.click(screen.getByRole("button", { name: /新建会话/ }));
    fireEvent.click(screen.getByRole("button", { name: "停止并新建" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("原会话已保留");
    expect(screen.getByText("普通代码")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试停止" })).toBeInTheDocument();
    expect(state.controller.handleStartNewChat).not.toHaveBeenCalled();
  });
});
