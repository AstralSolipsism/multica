/* eslint-disable no-restricted-syntax -- Approved Shanhai custom comp intentionally uses fixed zh-CN copy. */
import { useLayoutEffect, useRef, useState } from "react";
import type { Agent, ChatMessage, User } from "@multica/core/types";
import { useChatStore } from "@multica/core/chat";
import { useVoiceSettingsStore } from "@multica/core/voice";
import {
  createShortcutChord,
  useShortcutStore,
} from "@multica/core/shortcuts";
import {
  ChatInput,
  ChatMessageList,
  ChatMessageSkeleton,
  ChatQueue,
  ChatReplyActionsProvider,
  useChatController,
} from "@multica/views/chat";
import { DynamicBlockFramelessProvider } from "@multica/views/editor";
import {
  ShanhaiCanvas,
  ShanhaiGuard,
  ShanhaiLoading,
  ShanhaiStandby,
  ShanhaiTopBar,
} from "./shell";

const INPUT_PLACEHOLDER = "输入指令或问题… [ENTER 发送 / SHIFT+ENTER 换行]";
const INPUT_TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function renderShanhaiUserMessageHeader(
  message: ChatMessage,
  ordinal: number,
) {
  return (
    <div className="shanhai-message-meta">
      <span>{`${String(ordinal).padStart(2, "0")} // INPUT`}</span>
      <time dateTime={message.created_at}>
        {INPUT_TIME_FORMATTER.format(new Date(message.created_at))}
      </time>
    </div>
  );
}

export function ShanhaiLockedChat({
  agent,
  user,
}: {
  agent: Agent;
  user: User;
}) {
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    if (localStorage.getItem("multica_voice_input") === null) {
      useVoiceSettingsStore.getState().update({ enabled: true });
    }
    useShortcutStore
      .getState()
      .setShortcut("send", createShortcutChord("Enter"));
    const store = useChatStore.getState();
    store.setSelectedAgentId(agent.id);
    store.setSelectedProjectId(null);
    store.setActiveSession(null);
    setReady(true);
  }, [agent.id]);

  if (!ready) return <ShanhaiLoading />;
  return <ShanhaiChat agent={agent} user={user} />;
}

function ShanhaiChat({ agent, user }: { agent: Agent; user: User }) {
  const c = useChatController({ isActive: true });
  const [confirmNew, setConfirmNew] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const messagesReady = c.hasMessages && !c.showSkeleton;

  useLayoutEffect(() => {
    if (!messagesReady) return;
    const root = scrollRef.current;
    if (!root) return;
    const markEntities = () => {
      for (const code of root.querySelectorAll<HTMLElement>(":not(pre) > code")) {
        const text = code.textContent?.trimStart() ?? "";
        const entity = text.startsWith("图纸")
          ? "dwg"
          : text.startsWith("GHCX")
            ? "ghcx"
            : text.startsWith("SCD")
              ? "scd"
              : null;
        if (entity) code.dataset.shanhaiEntity = entity;
        else code.removeAttribute("data-shanhai-entity");
      }
    };
    markEntities();
    const observer = new MutationObserver(markEntities);
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [messagesReady, c.activeSessionId]);

  if (c.agentContextError) {
    return (
      <ShanhaiGuard
        kind="channel"
        email={user.email}
        title="山海中枢信息暂时无法同步"
        description="权限信息尚未完成同步，请重试；不会在信息缺失时切换通道。"
        onRetry={() => void c.retryAgentContext()}
      />
    );
  }
  if (!c.agentsSettled) return <ShanhaiLoading />;
  if (c.activeAgent?.id !== agent.id || c.isAgentAccessRevoked) {
    return <ShanhaiGuard kind="channel" email={user.email} />;
  }

  const startNewChat = () => {
    setConfirmNew(false);
    setStopFailed(false);
    c.handleStartNewChat(agent);
  };
  const requestNewChat = () => {
    setStopFailed(false);
    if (c.pendingTaskId) setConfirmNew(true);
    else startNewChat();
  };
  const stopAndStartNewChat = async () => {
    setStopping(true);
    setStopFailed(false);
    const stopped = await c.handleStop();
    setStopping(false);
    if (!stopped) {
      setStopFailed(true);
      return;
    }
    startNewChat();
  };
  const unavailable =
    c.isSessionArchived ||
    c.isAgentArchived ||
    !c.isAgentRuntimeBound;
  const statusBanner = !c.isAgentRuntimeBound
    ? "山海中枢运行通道未连接"
    : c.availability === "offline" || c.availability === "unstable"
      ? "连接已中断，正在重试…"
      : null;

  return (
    <ChatReplyActionsProvider handleSend={c.handleSend}>
      <main className="shanhai-chat-view">
        <ShanhaiTopBar
          email={user.email}
          online={c.availability !== "offline"}
          onNewChat={requestNewChat}
        />
        <ShanhaiCanvas>
          <div ref={scrollRef} className="shanhai-scroll">
            {c.showSkeleton ? (
              <ChatMessageSkeleton />
            ) : c.hasMessages ? (
              <DynamicBlockFramelessProvider>
                <ChatMessageList
                  key={c.activeSessionId}
                  revealKey={c.activeSessionId}
                  messages={c.messages}
                  renderUserMessageHeader={renderShanhaiUserMessageHeader}
                  pendingTask={c.pendingTask}
                  availability={c.availability}
                  hasOlderMessages={c.hasOlderMessages}
                  isFetchingOlderMessages={c.isFetchingOlderMessages}
                  onLoadOlderMessages={() => void c.fetchOlderMessages()}
                  resumeFollowNonce={c.resumeFollowNonce}
                  quickActionsDisabled
                />
              </DynamicBlockFramelessProvider>
            ) : (
              <ShanhaiStandby />
            )}
          </div>
          {statusBanner && (
            <div className="shanhai-status-banner" role="status">
              {statusBanner}
            </div>
          )}
          <div className="shanhai-dock">
            <ChatQueue
              tasks={c.pendingTask?.queued_tasks ?? []}
              headStatus={c.pendingTask?.status}
              onSendNow={c.handleSendQueuedTaskNow}
              sendNowDisabled={c.isAgentAccessRevoked}
              onEdit={c.handleEditQueuedTask}
              onRemove={c.handleRemoveQueuedTask}
              onClear={c.handleClearQueuedTasks}
            />
            <section className="shanhai-console" aria-label="指令输入">
              <i className="shanhai-console-corner-tr" />
              <i className="shanhai-console-corner-bl" />
              {c.pendingTaskId && <i className="shanhai-running-line" />}
              <div className="shanhai-console-head">
                <span className="shanhai-tab-label">
                  指令输入<small>INPUT</small>
                </span>
                <span className="shanhai-stripes" />
                <span className="shanhai-console-hint">
                  <kbd>ENTER</kbd> 发送 / <kbd>SHIFT+ENTER</kbd> 换行
                </span>
              </div>
              <ChatInput
                onSend={c.handleSend}
                restoreDraftRequest={c.restoreDraftRequest}
                conversationStarterRequest={c.conversationStarterRequest}
                onConversationStarterApplied={c.handleConversationStarterApplied}
                draftInsertRequest={c.draftInsertRequest}
                onDraftInsertApplied={c.handleDraftInsertApplied}
                onRestoreDraftApplied={c.handleRestoreDraftApplied}
                uploadEnabled={c.uploadEnabled && !c.isAgentAccessRevoked}
                onStop={c.handleStop}
                isRunning={!!c.pendingTaskId}
                allowSubmitWhileRunning={c.pendingTask?.supports_queue === true}
                canSteerWhileRunning={c.pendingTask?.can_supplement}
                disabled={unavailable}
                agentArchived={c.isAgentArchived}
                agentRuntimeRequired={!c.isAgentRuntimeBound}
                agentName="山海"
                placeholder={INPUT_PLACEHOLDER}
                disableMentions
                focusRequest={c.focusInputRequest}
              />
            </section>
          </div>
        </ShanhaiCanvas>
        {confirmNew && (
          <div className="shanhai-confirm" role="dialog" aria-label="新建会话确认">
            <small>CONFIRM // NEW SESSION</small>
            <strong>停止当前生成并新建会话？</strong>
            <p>当前回复将被终止，新会话仍连接山海中枢。</p>
            {stopFailed && (
              <p role="alert">停止请求未确认，原会话已保留。请重试。</p>
            )}
            <div>
              <button disabled={stopping} onClick={() => setConfirmNew(false)}>
                继续等待
              </button>
              <button
                className="primary shanhai-cut"
                disabled={stopping}
                onClick={() => void stopAndStartNewChat()}
              >
                {stopping ? "停止确认中…" : stopFailed ? "重试停止" : "停止并新建"}
              </button>
            </div>
          </div>
        )}
      </main>
    </ChatReplyActionsProvider>
  );
}
