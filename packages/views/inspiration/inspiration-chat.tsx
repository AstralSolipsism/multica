"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  api,
  inspirationKeys,
  type InspirationItemDetail,
  type InspirationManagementAgent,
} from "@multica/core/api";
import type {
  Agent,
  Attachment,
  ChatMessage,
} from "@multica/core/types";
import { CHAT_DEFAULT_H, CHAT_DEFAULT_W, CHAT_MIN_H, CHAT_MIN_W } from "@multica/core/chat";
import {
  chatKeys,
  pendingChatTaskOptions,
  usePendingChatTurnPolling,
} from "@multica/core/chat/queries";
import { upsertChatMessageToCaches } from "@multica/core/chat/message-cache";
import { resolvePublicFileUrl } from "@multica/core/workspace/avatar-url";
import { ActorAvatar } from "@multica/ui/components/common/actor-avatar";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { Button } from "@multica/ui/components/ui/button";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@multica/ui/components/ui/popover";
import type { AvatarSize } from "@multica/ui/lib/avatar-size";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import {
  BookOpen,
  Check,
  ChevronDown,
  Play,
  Plus,
  Undo2,
  X,
} from "@multica/ui/icons";
import { ChatInput } from "../chat/components/chat-input";
import { ChatResizeHandles } from "../chat/components/chat-resize-handles";
import { ChatWindowMessages } from "../chat/components/chat-window-messages";
import { seedAcceptedPendingTask } from "../chat/components/use-chat-conversation";
import { useChatDraftRestore } from "../chat/components/use-chat-draft-restore";
import { useChatTaskActions } from "../chat/components/use-chat-task-actions";
import { useAppForeground } from "../common/use-app-foreground";
import { InspirationCover } from "./item-cover";
import { inspirationErrorMessage } from "./errors";
import { useInspirationPlayer } from "./player";
import { useInspirationUndo } from "./use-inspiration-undo";
import {
  appendKbContext,
  parseInspirationChatBlocks,
  parseKbItemKey,
  stripKbContext,
  type InspirationKbCard,
  type InspirationKbReceipt,
} from "./chat-protocol";
import type { InspirationFocus } from "./types";

function AgentAvatar({
  name,
  avatarUrl,
  size = "md",
}: {
  name: string;
  avatarUrl: string | null;
  size?: AvatarSize;
}) {
  return (
    <ActorAvatar
      name={name}
      initials={name.trim().slice(0, 2)}
      avatarUrl={avatarUrl?.startsWith("/") ? resolvePublicFileUrl(avatarUrl) : avatarUrl}
      isAgent
      size={size}
    />
  );
}

export function InspirationAgentPicker({
  workspaceId,
  agents,
  value,
  onChange,
  openRequest = 0,
}: {
  workspaceId: string;
  agents: Agent[];
  value: InspirationManagementAgent;
  onChange: (next: InspirationManagementAgent) => void;
  openRequest?: number;
}) {
  const { t } = useT("inspiration");
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (openRequest > 0) setOpen(true);
  }, [openRequest]);
  const save = useMutation({
    mutationFn: (agentId: string | null) =>
      api.setInspirationManagementAgent(workspaceId, agentId),
    onSuccess: (next) => {
      queryClient.setQueryData(inspirationKeys.managementAgent(workspaceId), next);
      onChange(next);
      setOpen(false);
      void queryClient.invalidateQueries({
        queryKey: inspirationKeys.managementAgent(workspaceId),
      });
    },
  });

  // Non-admins never get a mutation control even if a parent leaves this mounted.
  if (value.caller.role !== "admin") return null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={cn(
          "flex h-8 min-w-0 items-center gap-2 rounded-lg border border-border bg-background px-2.5 text-label outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
          !value.agent && "border-dashed text-muted-foreground",
        )}
        aria-label={value.agent ? t(($) => $.chat.agent_label, { name: value.agent.name }) : t(($) => $.chat.assign_agent)}
      >
        {value.agent ? (
          <AgentAvatar name={value.agent.name} avatarUrl={value.agent.avatar_url} size="sm" />
        ) : (
          <Plus className="size-4" aria-hidden />
        )}
        <span className="max-w-36 truncate">
          {value.agent?.name ?? t(($) => $.chat.assign_agent)}
        </span>
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-3">
        <PopoverHeader>
          <PopoverTitle>{t(($) => $.chat.picker_title)}</PopoverTitle>
          <PopoverDescription className="text-caption">
            {t(($) => $.chat.picker_description)}
          </PopoverDescription>
        </PopoverHeader>
        <div className="max-h-72 space-y-1 overflow-y-auto" aria-label={t(($) => $.chat.workspace_agents)}>
          {agents.length === 0 ? (
            <p className="px-2 py-5 text-center text-caption text-muted-foreground">
              {t(($) => $.chat.no_agents)}
            </p>
          ) : agents.map((agent) => (
            <button
              key={agent.id}
              type="button"
              aria-pressed={value.agent_id === agent.id}
              disabled={save.isPending}
              onClick={() => save.mutate(agent.id)}
              className="flex w-full items-start gap-2 rounded-lg border border-transparent p-2 text-left outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 aria-pressed:border-brand aria-pressed:bg-brand/7"
            >
              <AgentAvatar name={agent.name} avatarUrl={agent.avatar_url} size="lg" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{agent.name}</span>
                <span className="block truncate text-caption text-muted-foreground">
                  {agent.description}
                </span>
              </span>
              {value.agent_id === agent.id ? (
                <Check className="mt-1 size-4 shrink-0 text-brand" aria-hidden />
              ) : null}
            </button>
          ))}
        </div>
        {save.error ? (
          <p role="alert" className="text-caption text-destructive">
            {inspirationErrorMessage(save.error, t(($) => $.chat.save_agent_failed), t(($) => $.common.admin_required))}
          </p>
        ) : null}
        <div className="flex justify-end border-t border-border pt-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-destructive"
            disabled={!value.agent_id || save.isPending}
            onClick={() => save.mutate(null)}
          >
            {t(($) => $.chat.clear_agent)}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function InspirationCardMessage({
  workspaceId,
  card,
  onOpenConcept,
}: {
  workspaceId: string;
  card: InspirationKbCard;
  onOpenConcept: (conceptId: string) => void;
}) {
  const { t } = useT("inspiration");
  const player = useInspirationPlayer();
  const key = parseKbItemKey(card.item_key);
  const detail = useQuery({
    queryKey: inspirationKeys.item(workspaceId, key?.platform ?? "", key?.id ?? ""),
    queryFn: () => api.getInspirationItem(workspaceId, key!.platform, key!.id),
    enabled: !!key,
    staleTime: 60_000,
  });

  if (detail.isPending) {
    return (
      <div role="status" className="flex gap-3 rounded-xl border border-border p-3">
        <Skeleton className="h-20 w-24 shrink-0" />
        <div className="flex-1 space-y-2 py-1">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-3 w-full" />
          <span className="sr-only">{t(($) => $.chat.loading_item)}</span>
        </div>
      </div>
    );
  }
  if (detail.isError) {
    return (
      <div role="alert" className="rounded-xl border border-destructive/30 p-3 text-caption">
        <p className="text-destructive">
          {inspirationErrorMessage(detail.error, t(($) => $.chat.item_load_failed), t(($) => $.common.admin_required))}
        </p>
        <Button type="button" variant="outline" size="xs" className="mt-2" onClick={() => void detail.refetch()}>
          {t(($) => $.common.retry)}
        </Button>
      </div>
    );
  }

  const item: InspirationItemDetail = detail.data;
  return (
    <article className="rounded-xl border border-border bg-background p-2" data-kb-card={card.item_key}>
      <div className="flex gap-3">
        <div className="w-24 shrink-0 self-start overflow-hidden rounded-md bg-muted">
          <InspirationCover item={item} sizes="96px" className="h-20" />
        </div>
        <div className="min-w-0 flex-1">
          <h4 className="line-clamp-2 font-medium leading-5">{item.title}</h4>
          <p className="mt-0.5 truncate text-caption text-muted-foreground">
            {item.platform}{item.category ? ` · ${item.category}` : ""}
          </p>
          <p className="mt-1 line-clamp-2 text-caption leading-5 text-muted-foreground">
            {item.highlight}
          </p>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {item.content_type === "video" ? (
          <Button type="button" size="xs" onClick={() => player.play(item)}>
            <Play aria-hidden />{t(($) => $.chat.anchor_play)}
          </Button>
        ) : (
          <Button type="button" size="xs" onClick={() => player.openItem(item)}>
            <BookOpen aria-hidden />{t(($) => $.chat.go_to_highlight)}
          </Button>
        )}
        <Button type="button" variant="outline" size="xs" onClick={() => player.openItem(item)}>
          {t(($) => $.chat.details)}
        </Button>
        {item.concepts.map((concept) => (
          <Button
            key={concept.concept_id}
            type="button"
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            onClick={() => onOpenConcept(concept.concept_id)}
          >
            {concept.title}
          </Button>
        ))}
      </div>
    </article>
  );
}

export function InspirationReceiptMessage({
  workspaceId,
  receipt,
  undoneOperationIds,
  onUndone,
}: {
  workspaceId: string;
  receipt: InspirationKbReceipt;
  undoneOperationIds?: ReadonlySet<string>;
  onUndone?: (operationId: string) => void;
}) {
  const { t } = useT("inspiration");
  const undo = useInspirationUndo(workspaceId, {
    onSuccess: () => {
      onUndone?.(receipt.operation_id);
      toast.success(t(($) => $.chat.undone_toast));
    },
    onError: (error) => toast.error(inspirationErrorMessage(error, t(($) => $.chat.undo_failed), t(($) => $.common.admin_required))),
  });
  const undone = receipt.undone === true || undoneOperationIds?.has(receipt.operation_id) === true;
  return (
    <section className="rounded-xl bg-muted/60 p-3" data-kb-receipt={receipt.operation_id}>
      <div className="flex items-start gap-2">
        <Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
        <ul className="min-w-0 flex-1 space-y-1 text-caption leading-5">
          {receipt.summary.map((line, index) => <li key={`${index}:${line}`}>{line}</li>)}
        </ul>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={undone || undo.isPending}
          onClick={() => undo.mutate(receipt.operation_id)}
        >
          <Undo2 aria-hidden />{undone ? t(($) => $.chat.undone) : undo.isPending ? t(($) => $.chat.undoing) : t(($) => $.common.undo)}
        </Button>
      </div>
    </section>
  );
}

interface ChatLayout {
  x: number;
  y: number;
  width: number;
  height: number;
  moved: boolean;
}

function parseChatLayout(value: unknown): ChatLayout | null {
  if (!value || typeof value !== "object" || !("x" in value) || !("y" in value) || !("width" in value) || !("height" in value)) return null;
  if (typeof value.x !== "number" || !Number.isFinite(value.x)) return null;
  if (typeof value.y !== "number" || !Number.isFinite(value.y)) return null;
  if (typeof value.width !== "number" || !Number.isFinite(value.width) || value.width <= 0) return null;
  if (typeof value.height !== "number" || !Number.isFinite(value.height) || value.height <= 0) return null;
  if (!("moved" in value) || value.moved !== true) return null;
  return { x: value.x, y: value.y, width: value.width, height: value.height, moved: true };
}

function clampLayout(layout: ChatLayout): ChatLayout {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const maxWidth = Math.max(1, viewportWidth - 16);
  const maxHeight = Math.max(1, viewportHeight - 16);
  const width = Math.min(maxWidth, Math.max(CHAT_MIN_W, layout.width));
  const height = Math.min(maxHeight, Math.max(CHAT_MIN_H, layout.height));
  return {
    ...layout,
    width,
    height,
    x: Math.min(Math.max(8, layout.x), Math.max(8, viewportWidth - width - 8)),
    y: Math.min(Math.max(8, layout.y), Math.max(8, viewportHeight - height - 8)),
  };
}

function resizeLayout(layout: ChatLayout, dw: number, dh: number, dockLeft: boolean): ChatLayout {
  // Keep the opposite edges fixed, including when a drag reaches the viewport.
  const right = layout.x + layout.width;
  const bottom = layout.y + layout.height;
  const availableWidth = (dockLeft ? window.innerWidth - layout.x : right) - 8;
  const width = Math.min(availableWidth, Math.max(CHAT_MIN_W, layout.width + dw));
  const height = Math.min(bottom - 8, Math.max(CHAT_MIN_H, layout.height + dh));
  return { x: dockLeft ? layout.x : right - width, y: bottom - height, width, height, moved: true };
}

function defaultChatLayout(left: boolean): ChatLayout {
  const size = { width: CHAT_DEFAULT_W, height: CHAT_DEFAULT_H, moved: false };
  if (typeof window === "undefined") return { ...size, x: 20, y: 20 };
  return clampLayout({
    ...size,
    x: left ? 20 : window.innerWidth - size.width - 20,
    y: window.innerHeight - size.height - 20,
  });
}

function readChatLayout(storageKey: string, left: boolean): ChatLayout {
  const fallback = defaultChatLayout(left);
  if (typeof window === "undefined") return fallback;
  try {
    const stored = window.localStorage.getItem(storageKey);
    if (!stored) return fallback;
    const parsed = parseChatLayout(JSON.parse(stored));
    return parsed ? clampLayout(parsed) : fallback;
  } catch {
    return fallback;
  }
}

type Gesture = {
  pointerId: number;
  startX: number;
  startY: number;
  layout: ChatLayout;
  kind: "move" | "left" | "top" | "corner";
};

export function InspirationChat({
  workspaceId,
  managementAgent,
  isAdmin,
  focus,
  onOpenConcept,
  onRequestAgentPicker,
}: {
  workspaceId: string;
  managementAgent: InspirationManagementAgent;
  isAdmin: boolean;
  focus: InspirationFocus;
  onOpenConcept: (conceptId: string) => void;
  onRequestAgentPicker: () => void;
}) {
  const { t } = useT("inspiration");
  const { t: tAgents } = useT("agents");
  const agent = managementAgent.agent;
  const agentId = managementAgent.agent_id;
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [action, setAction] = useState<"sending" | "stopping" | null>(null);
  const stopRequested = useRef(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendScrollNonce, setSendScrollNonce] = useState(0);
  const [undoneOperations, setUndoneOperations] = useState<Record<string, ReadonlySet<string>>>({});
  const draftKey = `inspiration-chat:${workspaceId}`;
  const dockLeft = isAdmin && focus.view === "review";
  const storageKey = `${draftKey}:window${dockLeft ? ":review" : ""}`;
  const [layout, setLayout] = useState<ChatLayout>(() => readChatLayout(storageKey, dockLeft));
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const gestureRef = useRef<Gesture | null>(null);
  const previousAgentId = useRef(agentId);

  const markOperationUndone = useCallback((operationId: string) => {
    setUndoneOperations((current) => ({
      ...current,
      [workspaceId]: new Set(current[workspaceId]).add(operationId),
    }));
  }, [workspaceId]);

  useEffect(() => {
    setLayout(readChatLayout(storageKey, dockLeft));
  }, [storageKey, dockLeft]);

  useEffect(() => {
    if (previousAgentId.current === agentId) return;
    previousAgentId.current = agentId;
    setSessionId(null);
    setOpen(false);
    setSendError(null);
  }, [agentId]);

  useEffect(() => {
    const onResize = () => setLayout((current) =>
      current.moved ? clampLayout(current) : defaultChatLayout(dockLeft),
    );
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [dockLeft]);

  const pendingQuery = useQuery(pendingChatTaskOptions(sessionId ?? ""));
  const pendingTask = pendingQuery.data;
  const pendingTaskId = pendingTask?.task_id ?? null;
  usePendingChatTurnPolling(workspaceId, sessionId ?? "", pendingTaskId);
  const appForeground = useAppForeground();
  const { restoreDraftRequest, enqueueLocalRestore, handleRestoreDraftApplied } =
    useChatDraftRestore(sessionId, open && appForeground);
  const { cancelChatTask } = useChatTaskActions(sessionId, enqueueLocalRestore);
  const cancelTurn = useCallback(async (taskId: string, targetSessionId: string) => {
    const result = await cancelChatTask(taskId, targetSessionId, {
      restoreDraftToInput: true,
      source: "inspiration-chat",
    });
    if (!result) toast.error(tAgents(($) => $.row_actions.cancel_failed_toast));
  }, [cancelChatTask, tAgents]);

  const stop = useCallback(() => {
    if (action === "sending") {
      // A first send may still be creating the session or awaiting its task id.
      stopRequested.current = true;
      setAction("stopping");
    } else if (!action && pendingTaskId && sessionId) {
      setAction("stopping");
      void cancelTurn(pendingTaskId, sessionId).finally(() => setAction(null));
    }
  }, [action, cancelTurn, pendingTaskId, sessionId]);

  const persistLayout = useCallback((next: ChatLayout) => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Storage can be unavailable in private/embedded contexts; the live layout still works.
    }
  }, [storageKey]);

  const finishGesture = useCallback((event: PointerEvent) => {
    if (gestureRef.current?.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    persistLayout(layoutRef.current);
  }, [persistLayout]);

  const startGesture = useCallback((event: PointerEvent, kind: Gesture["kind"]) => {
    if (event.button !== 0 || gestureRef.current) return;
    event.preventDefault();
    if (event.currentTarget instanceof HTMLButtonElement) event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      layout: layoutRef.current,
      kind,
    };
  }, []);

  const moveGesture = useCallback((event: PointerEvent) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    const next = gesture.kind === "move"
      ? clampLayout({ ...gesture.layout, x: gesture.layout.x + dx, y: gesture.layout.y + dy, moved: true })
      : resizeLayout(
          gesture.layout,
          gesture.kind === "top" ? 0 : dockLeft ? dx : -dx,
          gesture.kind === "left" ? 0 : -dy,
          dockLeft,
        );
    layoutRef.current = next;
    setLayout(next);
  }, [dockLeft]);

  const nudge = useCallback((event: KeyboardEvent<HTMLButtonElement>, kind: "move" | "resize") => {
    const directions: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    const direction = directions[event.key];
    if (!direction) return;
    event.preventDefault();
    const distance = event.shiftKey ? 48 : 16;
    const current = layoutRef.current;
    const dx = direction[0] * distance;
    const dy = direction[1] * distance;
    const next = kind === "move"
      ? clampLayout({ ...current, x: current.x + dx, y: current.y + dy, moved: true })
      : resizeLayout(current, dx, dy, dockLeft);
    layoutRef.current = next;
    setLayout(next);
    persistLayout(next);
  }, [dockLeft, persistLayout]);

  const sendMessage = useCallback(async (
    content: string,
    attachmentIds?: string[],
    commitInput?: () => void,
    draftAttachments: Attachment[] = [],
  ): Promise<boolean> => {
    const text = content.trim();
    if (!text || !agentId || action || pendingTaskId) return false;
    stopRequested.current = false;
    setAction("sending");
    setSendError(null);
    try {
      let targetSessionId = sessionId;
      if (!targetSessionId) {
        const session = await api.createChatSession(
          { agent_id: agentId, title: t(($) => $.chat.session_title) },
          { workspaceId },
        );
        targetSessionId = session.id;
        setSessionId(targetSessionId);
        if (stopRequested.current) return false;
      }
      const wireContent = appendKbContext(text, focus);
      const result = await api.sendChatMessage(
        targetSessionId,
        wireContent,
        attachmentIds,
        { workspace: { workspaceId } },
      );
      const message: ChatMessage = {
        id: result.message_id,
        chat_session_id: targetSessionId,
        role: "user",
        content: wireContent,
        task_id: result.message_task_id ?? result.task_id,
        created_at: result.message_created_at ?? result.created_at,
        attachments: draftAttachments,
      };
      upsertChatMessageToCaches(queryClient, targetSessionId, message, { seedIfMissing: true });
      if (result.steered !== true) {
        seedAcceptedPendingTask(queryClient, targetSessionId, { ...result, content: wireContent });
      }
      void queryClient.invalidateQueries({ queryKey: chatKeys.messages(targetSessionId) });
      void queryClient.invalidateQueries({ queryKey: chatKeys.messagesPage(targetSessionId) });
      void queryClient.invalidateQueries({ queryKey: chatKeys.sessions(workspaceId) });
      commitInput?.();
      if (stopRequested.current) await cancelTurn(result.task_id, targetSessionId);
      if (!result.queued) setSendScrollNonce((nonce) => nonce + 1);
      return true;
    } catch (error) {
      setSendError(inspirationErrorMessage(error, t(($) => $.chat.send_failed), t(($) => $.common.admin_required)));
      return false;
    } finally {
      setAction(null);
    }
  }, [action, agentId, cancelTurn, focus, pendingTaskId, queryClient, sessionId, t, workspaceId]);

  const renderContent = useCallback((
    content: string,
    renderDefault: (value: string) => ReactNode,
  ) => {
    if (!content.includes("```kb-card") && !content.includes("```kb-receipt")) {
      return renderDefault(content);
    }
    const blocks = parseInspirationChatBlocks(content);
    if (blocks.length === 1 && blocks[0]?.kind === "text") {
      return renderDefault(blocks[0].content);
    }
    return (
      <div className="space-y-2">
        {blocks.map((block, index) => {
          if (block.kind === "text") {
            return block.content.trim() ? <div key={`text:${index}`}>{renderDefault(block.content)}</div> : null;
          }
          return block.kind === "card" ? (
            <InspirationCardMessage
              key={`card:${index}:${block.card.item_key}`}
              workspaceId={workspaceId}
              card={block.card}
              onOpenConcept={onOpenConcept}
            />
          ) : (
            <InspirationReceiptMessage
              key={`receipt:${index}:${block.receipt.operation_id}`}
              workspaceId={workspaceId}
              receipt={block.receipt}
              undoneOperationIds={undoneOperations[workspaceId]}
              onUndone={markOperationUndone}
            />
          );
        })}
      </div>
    );
  }, [markOperationUndone, onOpenConcept, undoneOperations, workspaceId]);

  if (!agent && !isAdmin) return null;

  if (!open || !agent) {
    return (
      <div className={cn("fixed bottom-5 z-50", dockLeft ? "left-5" : "right-5")}>
        {agent ? (
          <button
            type="button"
            aria-label={t(($) => $.chat.open_conversation, { name: agent.name })}
            title={agent.name}
            onClick={() => setOpen(true)}
            // eslint-disable-next-line no-restricted-syntax -- inspiration chat launcher, the one round button
            className="flex size-12 items-center justify-center rounded-full bg-background shadow-floating ring-1 ring-border outline-none transition-[box-shadow,scale] duration-150 hover:shadow-floating focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100"
          >
            <AgentAvatar name={agent.name} avatarUrl={agent.avatar_url} size="xl" />
          </button>
        ) : (
          <button
            type="button"
            aria-label={t(($) => $.chat.assign_agent)}
            title={t(($) => $.chat.assign_agent)}
            onClick={onRequestAgentPicker}
            // eslint-disable-next-line no-restricted-syntax -- unassigned inspiration chat launcher, the one round button
            className="flex size-12 items-center justify-center rounded-full border border-dashed border-muted-foreground bg-background text-muted-foreground shadow-surface outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Plus className="size-5" aria-hidden />
          </button>
        )}
      </div>
    );
  }

  return (
    <section
      role="dialog"
      aria-label={t(($) => $.chat.conversation_label, { name: agent.name })}
      className="fixed z-50 flex flex-col overflow-hidden rounded-2xl bg-surface-raised shadow-floating ring-1 ring-floating-border @container"
      onPointerMove={moveGesture}
      onPointerUp={finishGesture}
      onPointerCancel={finishGesture}
      style={{ left: layout.x, top: layout.y, width: layout.width, height: layout.height }}
    >
      <div className={cn(
        "pointer-events-none absolute inset-0 z-20 touch-none [&>div]:pointer-events-auto",
        dockLeft && "-scale-x-100 [&>.cursor-nw-resize]:cursor-ne-resize",
      )}>
        <ChatResizeHandles onDragStart={startGesture} />
      </div>
      <header className="flex shrink-0 items-center gap-2 border-b border-border/60 px-4 py-3">
        <button
          type="button"
          aria-label={t(($) => $.chat.move_window)}
          className="flex min-w-0 flex-1 cursor-grab touch-none items-center gap-2 self-stretch text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
          onPointerDown={(event) => startGesture(event, "move")}
          onKeyDown={(event) => nudge(event, "move")}
        >
          <AgentAvatar name={agent.name} avatarUrl={agent.avatar_url} size="md" />
          <span className="min-w-0 flex-1 truncate font-medium">{agent.name}</span>
        </button>
        <button
          type="button"
          className="sr-only focus:not-sr-only focus:text-caption"
          onKeyDown={(event) => nudge(event, "resize")}
        >
          {t(($) => $.chat.resize_window)}
        </button>
        <IconButton label={t(($) => $.chat.collapse)} size="icon-sm" onClick={() => setOpen(false)}>
          <X aria-hidden />
        </IconButton>
      </header>

      <ChatWindowMessages
        sessionId={sessionId}
        pendingTask={pendingTask}
        pendingTaskLoading={!!sessionId && pendingQuery.isLoading}
        availability={undefined}
        onQuickAction={({ prompt }) => sendMessage(prompt)}
        quickActionsDisabled={!!action || !!pendingTaskId}
        quickActionsPendingMessageId={null}
        sendScrollNonce={sendScrollNonce}
        transformContent={stripKbContext}
        transformUserContent={stripKbContext}
        renderContent={renderContent}
      >
        <div className="flex flex-1 items-center justify-center px-8 text-center text-caption leading-6 text-muted-foreground">
          {t(($) => $.chat.empty_hint, { name: agent.name })}
        </div>
      </ChatWindowMessages>
      {sendError ? (
        <div role="alert" className="mx-3 mb-2 rounded-lg bg-destructive/10 px-3 py-2 text-caption text-destructive">
          {sendError}
        </div>
      ) : null}
      <ChatInput
        onSend={sendMessage}
        uploadEnabled
        disabled={!!action}
        isRunning={!!pendingTaskId && !action}
        canStopSubmitting={action === "sending"}
        onStop={stop}
        agentName={agent.name}
        draftKeyOverride={draftKey}
        editorKeyOverride={draftKey}
        restoreDraftRequest={restoreDraftRequest && restoreDraftRequest.sessionId === sessionId
          ? { ...restoreDraftRequest, sessionId: draftKey, content: stripKbContext(restoreDraftRequest.content) }
          : null}
        onRestoreDraftApplied={handleRestoreDraftApplied}
      />
    </section>
  );
}
