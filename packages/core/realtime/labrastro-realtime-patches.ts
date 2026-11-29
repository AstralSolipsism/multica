import type { QueryClient } from "@tanstack/react-query";
import { parseWithFallback } from "../api/schema";
import { TaskMessagePayloadSchema } from "../api/schemas";
import { invalidateAgentFolderQueries } from "../agents/folder-queries";
import { getCurrentWsId } from "../platform/workspace-storage";
import { projectKeys } from "../projects/queries";
import { runtimeKeys } from "../runtimes/queries";
import { skillPackageKeys } from "../skills/package-queries";
import { githubKeys } from "../github/queries";
import { invalidateIssueQueries } from "../issues/invalidation";
import {
  onInboxReadState,
  onInboxInvalidate,
  onInboxSummaryInvalidate,
} from "../inbox/ws-updaters";
import { workspaceKeys } from "../workspace/queries";
import type { WSMessage } from "../types/events";
import type { Agent, AgentStatusPayload, TaskMessagePayload } from "../types";

export { invalidateIssueQueries as invalidateLabrastroIssueQueries } from "../issues/invalidation";

export const LABRASTRO_SPECIFIC_EVENTS = ["task:progress"];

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
  runtime: (qc, wsId) => {
    // Telemetry updates refetch runtime state only; daemon heartbeat and
    // registration semantics stay on the upstream daemon prefix.
    qc.invalidateQueries({ queryKey: runtimeKeys.all(wsId) });
  },
  github_installation: (qc, wsId) => {
    // Another manager connecting or disconnecting here flips `connected` on
    // the installations offered for reuse.
    qc.invalidateQueries({ queryKey: githubKeys.appInstallations(wsId) });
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

export function createLabrastroRealtimeMessageHandler(
  qc: QueryClient,
  scheduleWorkingAgentRefresh: (wsId: string) => void,
  debouncedRefresh: (prefix: string, fn: () => void) => void,
  invalidateSquadMemberStatusQueries: (qc: QueryClient, wsId: string) => void,
) {
  return (msg: WSMessage): boolean => {
    if (msg.type === "inbox:read" || msg.type === "inbox:unread") {
      const payload = msg.payload as {
        item_id?: string; workspace_id?: string;
      };
      const wsId = payload.workspace_id ?? getCurrentWsId();
      if (wsId && payload.item_id) {
        void onInboxReadState(qc, wsId, payload.item_id, msg.type === "inbox:read");
      } else if (wsId) {
        void onInboxInvalidate(qc, wsId);
      }
      void onInboxSummaryInvalidate(qc);
      return true;
    }
    if (msg.type === "agent:status") {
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
