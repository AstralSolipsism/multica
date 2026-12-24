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
  ChatPendingTask,
  ChatQuickAction,
} from "@multica/core/types";
import {
  chatKeys,
  pendingChatTaskOptions,
  usePendingChatTurnPolling,
} from "@multica/core/chat/queries";
import { enqueuePendingChatTask } from "@multica/core/chat/pending";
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
  GripVertical,
  Play,
  Plus,
  Undo2,
  X,
} from "@multica/ui/icons";
import { ChatInput } from "../chat/components/chat-input";
import { ChatWindowMessages } from "../chat/components/chat-window-messages";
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
              className="flex w-full items-start gap-2.5 rounded-lg border border-transparent p-2 text-left outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 aria-pressed:border-brand aria-pressed:bg-brand/7"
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
    <article className="rounded-xl border border-border bg-background p-2.5" data-kb-card={card.item_key}>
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
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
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
      <div className="flex items-start gap-2.5">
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
  const minWidth = Math.min(340, maxWidth);
  const minHeight = Math.min(380, maxHeight);
  const width = Math.min(maxWidth, Math.max(minWidth, layout.width));
  const height = Math.min(maxHeight, Math.max(minHeight, layout.height));
  return {
    ...layout,
    width,
    height,
    x: Math.min(Math.max(8, layout.x), Math.max(8, viewportWidth - width - 8)),
    y: Math.min(Math.max(8, layout.y), Math.max(8, viewportHeight - height - 8)),
  };
}

function defaultChatLayout(left: boolean): ChatLayout {
  if (typeof window === "undefined") {
    return { x: 16, y: 16, width: 392, height: 560, moved: false };
  }
  return clampLayout({
    x: left ? 16 : window.innerWidth - 392 - 20,
    y: window.innerHeight - 560 - 20,
    width: 392,
    height: 560,
    moved: false,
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
  kind: "move" | "resize";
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
  const agent = managementAgent.agent;
  const agentId = managementAgent.agent_id;
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendScrollNonce, setSendScrollNonce] = useState(0);
  const [undoneOperations, setUndoneOperations] = useState<Record<string, ReadonlySet<string>>>({});
  const storageKey = `inspiration-chat:${workspaceId}:window`;
  const dockLeft = isAdmin && focus.view === "review";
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
    const onResize = () => setLayout((current) => clampLayout(current));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const pendingQuery = useQuery(pendingChatTaskOptions(sessionId ?? ""));
  const pendingTask = pendingQuery.data;
  const pendingTaskId = pendingTask?.task_id ?? null;
  usePendingChatTurnPolling(workspaceId, sessionId ?? "", pendingTaskId);

  const persistLayout = useCallback((next: ChatLayout) => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Storage can be unavailable in private/embedded contexts; the live layout still works.
    }
  }, [storageKey]);

  const finishGesture = useCallback((event: PointerEvent<HTMLButtonElement>) => {
    if (gestureRef.current?.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    const next = { ...layoutRef.current, moved: true };
    layoutRef.current = next;
    setLayout(next);
    persistLayout(next);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, [persistLayout]);

  const startGesture = useCallback((event: PointerEvent<HTMLButtonElement>, kind: Gesture["kind"]) => {
    if (event.button !== 0 || gestureRef.current) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      layout: layoutRef.current,
      kind,
    };
  }, []);

  const moveGesture = useCallback((event: PointerEvent<HTMLButtonElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    const next = clampLayout(gesture.kind === "move"
      ? { ...gesture.layout, x: gesture.layout.x + dx, y: gesture.layout.y + dy, moved: true }
      : { ...gesture.layout, width: gesture.layout.width + dx, height: gesture.layout.height + dy, moved: true });
    layoutRef.current = next;
    setLayout(next);
  }, []);

  const nudge = useCallback((event: KeyboardEvent<HTMLButtonElement>, kind: Gesture["kind"]) => {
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
    const next = clampLayout(kind === "move"
      ? { ...current, x: current.x + direction[0] * distance, y: current.y + direction[1] * distance, moved: true }
      : { ...current, width: current.width + direction[0] * distance, height: current.height + direction[1] * distance, moved: true });
    layoutRef.current = next;
    setLayout(next);
    persistLayout(next);
  }, [persistLayout]);

  const sendMessage = useCallback(async (
    content: string,
    attachmentIds?: string[],
    commitInput?: () => void,
    draftAttachments: Attachment[] = [],
  ): Promise<boolean> => {
    const text = content.trim();
    if (!text || !agentId || sending || pendingTaskId) return false;
    setSending(true);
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
        queryClient.setQueryData<ChatPendingTask | undefined>(
          chatKeys.pendingTask(targetSessionId),
          (old) => {
            const next = enqueuePendingChatTask(old, {
              task_id: result.task_id,
              status: "queued",
              created_at: result.created_at,
              message_id: result.message_id,
              content: wireContent,
            }, result.queued);
            if (result.supports_queue === true || old?.supports_queue === true) {
              next.supports_queue = true;
            }
            return next;
          },
        );
        void queryClient.invalidateQueries({ queryKey: chatKeys.pendingTask(targetSessionId) });
      }
      void queryClient.invalidateQueries({ queryKey: chatKeys.messages(targetSessionId) });
      void queryClient.invalidateQueries({ queryKey: chatKeys.messagesPage(targetSessionId) });
      void queryClient.invalidateQueries({ queryKey: chatKeys.sessions(workspaceId) });
      commitInput?.();
      if (!result.queued) setSendScrollNonce((nonce) => nonce + 1);
      return true;
    } catch (error) {
      setSendError(inspirationErrorMessage(error, t(($) => $.chat.send_failed), t(($) => $.common.admin_required)));
      return false;
    } finally {
      setSending(false);
    }
  }, [agentId, focus, pendingTaskId, queryClient, sending, sessionId, t, workspaceId]);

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
      <div className="fixed bottom-5 right-5 z-50">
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
      className="fixed z-50 flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-background shadow-floating"
      style={{ left: layout.x, top: layout.y, width: layout.width, height: layout.height }}
    >
      <header className="flex h-12 shrink-0 items-center gap-1 border-b border-border bg-muted/35 pr-2">
        <button
          type="button"
          aria-label={t(($) => $.chat.move_window)}
          className="flex min-w-0 flex-1 cursor-grab touch-none items-center gap-2.5 self-stretch px-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
          onPointerDown={(event) => startGesture(event, "move")}
          onPointerMove={moveGesture}
          onPointerUp={finishGesture}
          onPointerCancel={finishGesture}
          onKeyDown={(event) => nudge(event, "move")}
        >
          <AgentAvatar name={agent.name} avatarUrl={agent.avatar_url} size="lg" />
          <span className="min-w-0 flex-1 truncate font-medium">{agent.name}</span>
          <GripVertical className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </button>
        <IconButton label={t(($) => $.chat.collapse)} size="icon-sm" onClick={() => setOpen(false)}>
          <X aria-hidden />
        </IconButton>
      </header>

      <div className="flex min-h-0 flex-1 flex-col @container">
        <ChatWindowMessages
          sessionId={sessionId}
          pendingTask={pendingTask}
          pendingTaskLoading={!!sessionId && pendingQuery.isLoading}
          availability={undefined}
          onQuickAction={(action: ChatQuickAction) => sendMessage(action.prompt)}
          quickActionsDisabled={sending || !!pendingTaskId}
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
      </div>

      <div className="shrink-0 border-t border-border">
        <ChatInput
          onSend={(content, attachmentIds, commitInput, draftAttachments) =>
            sendMessage(content, attachmentIds, commitInput, draftAttachments)
          }
          uploadEnabled
          disabled={sending || !!pendingTaskId}
          agentName={agent.name}
          draftKeyOverride={`inspiration-chat:${workspaceId}`}
          editorKeyOverride={`inspiration-chat:${workspaceId}`}
        />
      </div>
      <button
        type="button"
        aria-label={t(($) => $.chat.resize_window)}
        className="absolute bottom-0 right-0 z-10 size-5 cursor-nwse-resize touch-none rounded-tl-md text-muted-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        onPointerDown={(event) => startGesture(event, "resize")}
        onPointerMove={moveGesture}
        onPointerUp={finishGesture}
        onPointerCancel={finishGesture}
        onKeyDown={(event) => nudge(event, "resize")}
      >
        <GripVertical className="ml-auto size-3 rotate-45" aria-hidden />
      </button>
    </section>
  );
}
