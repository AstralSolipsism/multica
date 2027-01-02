import type { QueryClient } from "@tanstack/react-query";
import { parseWithFallback } from "../api/schema";
import { TaskMessagePayloadSchema } from "../api/schemas";
import { invalidateAgentFolderQueries } from "../agents/folder-queries";
import { agentTaskSnapshotKeys, agentTasksKeys } from "../agents/queries";
import { getCurrentWsId } from "../platform/workspace-storage";
import { projectKeys } from "../projects/queries";
import { wikiAgentKey } from "../projects/wiki-agent-queries";
import { dropRevokedWikiChecks, workspaceWikiChecksKey } from "../projects/wiki-checks-queries";
import { quotaSourceKeys } from "../runtimes/labrastro-quota-queries";
import { runtimeKeys } from "../runtimes/queries";
import { skillPackageKeys } from "../skills/package-queries";
import { invalidateIssueQueries } from "../issues/invalidation";
import {
  onInboxReadState,
  onInboxInvalidate,
  onInboxSummaryInvalidate,
} from "../inbox/ws-updaters";
import { workspaceKeys } from "../workspace/queries";
import { youShouldKnowKeys } from "../you-should-know/queries";
import { chatKeys } from "../chat/queries";
import { inspirationKeys } from "../api/labrastro-inspiration-api";
import { refreshInspirationPurposes } from "../inspiration/purposes";
import type { WSEventPayload, WSMessage } from "../types/events";
import { markForCoalescedRefresh } from "./coalesced-refresh";
import { refreshClauseReferences } from "../projects/traceability-queries";
import { refreshEngineeringQuestions } from "./labrastro-engineering-realtime";
import type {
  Agent,
  AgentStatusPayload,
  ChatSession,
  IssueTipChangedPayload,
  IssueTipStateChangedPayload,
  TaskMessagePayload,
} from "../types";
import type { IssueTipList, IssueTipUserState } from "../api/labrastro-ysk-schemas";

export { invalidateIssueQueries as invalidateLabrastroIssueQueries } from "../issues/invalidation";

export const LABRASTRO_SPECIFIC_EVENTS = ["task:progress", "inspiration:updated"];

export function invalidateLabrastroAgentFolderQueries(qc: QueryClient, wsId: string): void {
  void invalidateAgentFolderQueries(qc, wsId);
}

export function invalidateLabrastroEngineeringQueries(qc: QueryClient, wsId: string): void {
  qc.invalidateQueries({ queryKey: projectKeys.engineeringRoot(wsId) });
}

const extraRefreshes: Record<string, (qc: QueryClient, wsId: string) => void> = {
  agent: (qc, wsId) => {
    void invalidateAgentFolderQueries(qc, wsId);
  },
  member: (qc, wsId) => {
    void invalidateIssueQueries(qc, wsId, "graph");
  },
  skill: (qc, wsId) => {
    // Package writes create, adopt and delete skills without a folder event.
    qc.invalidateQueries({ queryKey: skillPackageKeys.tree(wsId) });
  },
  project: (qc, wsId) => {
    void invalidateIssueQueries(qc, wsId, "graph");
  },
  squad: (qc, wsId) => {
    void invalidateAgentFolderQueries(qc, wsId);
  },
  issue_status: (qc, wsId) => {
    void invalidateIssueQueries(qc, wsId, "graph");
  },
};

export function withLabrastroRealtimeRefreshes(
  qc: QueryClient,
  refreshMap: Record<string, () => void>,
): Record<string, () => void> {
  const wrapped = { ...refreshMap };
  for (const [prefix, extraRefresh] of Object.entries(extraRefreshes)) {
    const refresh = wrapped[prefix];
    wrapped[prefix] = () => {
      refresh?.();
      const wsId = getCurrentWsId();
      if (wsId) extraRefresh(qc, wsId);
    };
  }
  return wrapped;
}

function applyAgentStatusPatch(
  qc: QueryClient,
  wsId: string,
  payload: unknown,
): boolean {
  if (!payload || typeof payload !== "object") return false;
  const event = payload as Partial<AgentStatusPayload> & {
    agent_id?: string;
    status?: Agent["status"];
  };
  const agentId = event.agent?.id ?? event.agent_id;
  const status = event.agent?.status ?? event.status;
  if (!agentId || !status) return false;

  if (event.agent) {
    // TaskService status broadcasts omit runtime_bound; handler configuration
    // updates always include it and must refresh the authoritative list.
    if ("runtime_bound" in event.agent) return false;
  } else if (!Object.keys(event).every((key) => key === "agent_id" || key === "status")) {
    return false;
  }

  qc.setQueryData<Agent[]>(workspaceKeys.agents(wsId), (current) =>
    current?.map((agent) => agent.id === agentId ? { ...agent, status } : agent),
  );
  qc.setQueryData<Agent>(workspaceKeys.agent(wsId, agentId), (current) =>
    current ? { ...current, status } : current,
  );
  return true;
}

interface YskChatSessionPayload {
  chat_session_id?: string;
  title?: string;
  project_id?: string | null;
  status?: ChatSession["status"];
  updated_at?: string;
}

/** Patch `user_state` on one tip across every cached YSK list. */
function applyTipStateToCaches(
  qc: QueryClient,
  wsId: string,
  tipId: string,
  userState: IssueTipUserState | null,
) {
  for (const [key] of qc.getQueriesData<IssueTipList>({
    queryKey: youShouldKnowKeys.all(wsId),
  })) {
    qc.setQueryData<IssueTipList>(key, (old) =>
      old
        ? {
            ...old,
            tips: old.tips.map((tip) =>
              tip.id === tipId ? { ...tip, user_state: userState } : tip,
            ),
          }
        : old,
    );
  }
}

/**
 * A side chat stays out of the session list until its first message, so the
 * chat surfaces read it from its detail entry (useTipSideChatLookup). The list
 * handlers never reach that entry: keep renames and archiving in step with it.
 */
function applySessionUpdateToDetail(
  qc: QueryClient,
  wsId: string,
  payload: YskChatSessionPayload,
) {
  const sessionId = payload.chat_session_id;
  if (!sessionId) return;
  qc.setQueryData<ChatSession>(chatKeys.session(wsId, sessionId), (old) =>
    old
      ? {
          ...old,
          title: payload.title ?? old.title,
          ...("project_id" in payload ? { project_id: payload.project_id } : {}),
          status: payload.status ?? old.status,
          updated_at: payload.updated_at ?? old.updated_at,
        }
      : old,
  );
}

interface LabrastroYskRealtimeUpdater {
  /** Applies one event. True only when it was fully handled and no generic refresh is needed. */
  handleEvent: (msg: WSMessage) => boolean;
}

/**
 * You Should Know cache upkeep, driven from the single `onAny` handler in
 * use-realtime-sync instead of a second page-wide `ws.on` subscriber.
 *
 * The active-list refresh goes through the host's existing debounce, so this
 * owns no timer; reconnect invalidation is `invalidateLabrastroYskQueries`.
 */
function createLabrastroYskRealtimeUpdater(
  qc: QueryClient,
  scheduleActive: (run: () => void) => void,
): LabrastroYskRealtimeUpdater {
  const invalidateActive = () => {
    if (!getCurrentWsId()) return;
    scheduleActive(() => {
      const wsId = getCurrentWsId();
      if (wsId) qc.invalidateQueries({ queryKey: youShouldKnowKeys.active(wsId) });
    });
  };

  return {
    handleEvent(msg) {
      switch (msg.type) {
        case "issue_tip:created":
        case "issue_tip:updated": {
          const wsId = getCurrentWsId();
          if (!wsId) return true;
          const issueId = (msg.payload as IssueTipChangedPayload)?.tip?.issue_id;
          if (!issueId) {
            qc.invalidateQueries({ queryKey: youShouldKnowKeys.all(wsId) });
          } else {
            qc.invalidateQueries({ queryKey: youShouldKnowKeys.issueAnyStatus(wsId, issueId) });
            invalidateActive();
          }
          return true;
        }
        case "issue_tip_state:changed": {
          const wsId = getCurrentWsId();
          if (!wsId) return true;
          const { tip_id: tipId, state, feedback } = msg.payload as IssueTipStateChangedPayload;
          if (tipId && state) {
            applyTipStateToCaches(qc, wsId, tipId, { state, feedback: feedback ?? null });
          } else {
            qc.invalidateQueries({ queryKey: youShouldKnowKeys.all(wsId) });
          }
          return true;
        }
        case "chat:session_updated": {
          const wsId = getCurrentWsId();
          if (wsId) applySessionUpdateToDetail(qc, wsId, msg.payload as YskChatSessionPayload);
          // Chat has its own specific handlers; keep them running.
          return false;
        }
        case "chat:session_deleted": {
          const wsId = getCurrentWsId();
          const sessionId = (msg.payload as YskChatSessionPayload)?.chat_session_id;
          if (wsId && sessionId) qc.removeQueries({ queryKey: chatKeys.session(wsId, sessionId) });
          return false;
        }
        case "task:running":
        case "task:completed":
        case "task:failed":
        case "task:cancelled":
          invalidateActive();
          return false;
        default:
          return false;
      }
    },
  };
}

/** Reconnect hook for callers outside the `onAny` handler (the WS provider). */
export function invalidateLabrastroYskQueries(qc: QueryClient): void {
  const wsId = getCurrentWsId();
  if (wsId) qc.invalidateQueries({ queryKey: youShouldKnowKeys.all(wsId) });
}

export function createLabrastroRealtimeMessageHandler(
  qc: QueryClient,
  scheduleWorkingAgentRefresh: (wsId: string) => void,
  debouncedRefresh: (prefix: string, fn: () => void) => void,
  invalidateSquadMemberStatusQueries: (qc: QueryClient, wsId: string) => void,
) {
  const ysk = createLabrastroYskRealtimeUpdater(qc, (run) =>
    debouncedRefresh("ysk-active", run),
  );
  return (msg: WSMessage): boolean => {
    if (ysk.handleEvent(msg)) return true;
    if (msg.type === "runtime:telemetry_updated" || msg.type === "quota_source:updated") {
      const wsId = getCurrentWsId();
      if (!wsId) return true;
      const queryKey = msg.type === "runtime:telemetry_updated"
        ? runtimeKeys.list(wsId)
        : quotaSourceKeys.workspace(wsId);
      markForCoalescedRefresh(qc, wsId, [{ queryKey }]);
      return true;
    }
    if (msg.type === "inspiration:updated") {
      const payload = msg.payload as WSEventPayload<typeof msg.type>;
      const wsId = payload.workspace_id || getCurrentWsId();
      if (!wsId) return true;
      const parts = typeof payload.detail === "string" ? payload.detail.split("/") : [];
      const [resource, platform, itemId, field] = parts;
      if (parts.length === 4 && resource === "items" && platform && itemId && field === "purposes") {
        // A pending local write reconciles on settle, including any concurrent event.
        const mutationKey = inspirationKeys.item(wsId, platform, itemId);
        if (!qc.isMutating({ mutationKey, exact: true })) {
          refreshInspirationPurposes(qc, wsId, platform, itemId);
        }
      } else {
        void qc.invalidateQueries({ queryKey: inspirationKeys.all(wsId) });
      }
      return true;
    }
    // Keep the shared sync handlers active for all of these events.
    switch (msg.type) {
      case "issue:updated": {
        const { issue, status_changed } = msg.payload as WSEventPayload<typeof msg.type>;
        // Without a linked PR, only the status event toggles the recovery prompt.
        const wsId = getCurrentWsId();
        if (wsId && status_changed && issue?.id) {
          void qc.invalidateQueries({
            queryKey: projectKeys.engineeringRoot(wsId),
            predicate: ({ queryKey }) => queryKey[4] === "boundary-check" && queryKey[5] === issue.id,
          });
        }
        return false;
      }
      case "task:queued":
      case "task:running":
      case "task:completed":
      case "task:failed":
      case "task:cancelled": {
        const wsId = getCurrentWsId();
        if (
          wsId &&
          qc.getQueryCache().findAll({ queryKey: workspaceWikiChecksKey(wsId), type: "active" }).length > 0
        ) {
          debouncedRefresh(`wiki-checks:${wsId}`, () => {
            void qc.invalidateQueries({ queryKey: workspaceWikiChecksKey(wsId) });
          });
        }
        return false;
      }
      case "project:access_revoked": {
        const wsId = getCurrentWsId();
        const id = (msg.payload as WSEventPayload<typeof msg.type>).project_id;
        if (wsId && id) {
          // These caches live outside the project detail prefix. Discard check
          // titles and answers immediately, even if the next read fails.
          for (const queryKey of [wikiAgentKey(wsId, id), agentTaskSnapshotKeys.all(wsId), agentTasksKeys.all(wsId)]) {
            void qc.resetQueries({ queryKey });
          }
          dropRevokedWikiChecks(qc, wsId, id);
        }
        return false;
      }
      // Pending decisions also depend on the project lead and workspace managers.
      case "project:updated": {
        const wsId = getCurrentWsId();
        const id = (msg.payload as WSEventPayload<typeof msg.type>).project?.id;
        if (wsId && id) {
          refreshClauseReferences(qc, wsId, "access");
          qc.invalidateQueries({ queryKey: projectKeys.engineeringDecisionIssues(wsId, id) });
        }
        return false;
      }
      case "member:added":
      case "member:updated":
      case "member:removed": {
        const wsId = getCurrentWsId();
        if (wsId) {
          refreshClauseReferences(qc, wsId, "access");
          qc.invalidateQueries({ queryKey: projectKeys.engineeringDecisionRoot(wsId) });
        }
        return false;
      }
      case "comment:created":
      case "comment:updated":
      case "comment:deleted":
      case "comment:resolved":
      case "comment:unresolved":
        refreshEngineeringQuestions(qc, msg.payload as WSEventPayload<typeof msg.type>);
        return false;
    }
    if (msg.type === "inbox:unread") {
      const payload = msg.payload as {
        item_id?: string; workspace_id?: string;
      };
      const wsId = payload.workspace_id ?? getCurrentWsId();
      if (wsId && payload.item_id) {
        void onInboxReadState(qc, wsId, payload.item_id, false);
      } else if (wsId) {
        void onInboxInvalidate(qc, wsId);
      }
      void onInboxSummaryInvalidate(qc);
      return true;
    }
    if (msg.type === "agent:status" && !(msg.payload as AgentStatusPayload)?.status_only) {
      const wsId = getCurrentWsId();
      if (wsId && applyAgentStatusPatch(qc, wsId, msg.payload)) {
        scheduleWorkingAgentRefresh(wsId);
        debouncedRefresh("agent:status", () => {
          invalidateSquadMemberStatusQueries(qc, wsId);
        });
        return true;
      }
    }
    return false;
  };
}

export function createLabrastroTaskGraphRefresher(
  qc: QueryClient,
  isDisposed: () => boolean,
) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlight = new Set<string>();
  const dirty = new Set<string>();
  const schedule = (wsId: string) => {
    dirty.add(wsId);
    if (timers.has(wsId) || inFlight.has(wsId)) return;
    timers.set(wsId, setTimeout(async () => {
      timers.delete(wsId);
      dirty.delete(wsId);
      inFlight.add(wsId);
      try {
        await invalidateIssueQueries(qc, wsId, "graph");
      } finally {
        inFlight.delete(wsId);
        if (!isDisposed() && dirty.has(wsId)) schedule(wsId);
      }
    }, 100));
  };
  return {
    handle(prefix: string, type: string) {
      if (prefix !== "task" || type === "task:usage" || type === "task:coalesced") return;
      const wsId = getCurrentWsId();
      if (wsId) schedule(wsId);
    },
    dispose() {
      timers.forEach(clearTimeout);
      timers.clear();
      dirty.clear();
    },
  };
}

export function parseLabrastroTaskMessage(payload: unknown): TaskMessagePayload | null {
  return parseWithFallback<TaskMessagePayload | null>(
    payload, TaskMessagePayloadSchema, null, { endpoint: "WS task:message" },
  );
}
