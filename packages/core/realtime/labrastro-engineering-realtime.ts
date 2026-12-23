// Fork-owned engineering WebSocket subscriptions and invalidation rules
// (see docs/engineering/upstream-sync-checklist.md).

import type { QueryClient } from "@tanstack/react-query";
import type { EngineeringPendingIssue } from "../api";
import type { WSClient } from "../api/ws-client";
import { getCurrentWsId } from "../platform/workspace-storage";
import { engineeringProjectKeys, refreshEngineeringIssueTables } from "../projects/engineering-queries";
import type {
  CommentCreatedPayload,
  CommentDeletedPayload,
  CommentUpdatedPayload,
  ProjectUpdatedPayload,
  ProjectBaselineChangedPayload,
  ProjectBaselineCommentChangedPayload,
  ProjectEngineeringUpdatedPayload,
} from "../types/events";

/** Subscribes engineering cache invalidation; returns the unsubscribe fn. */
export function subscribeLabrastroEngineeringEvents(
  ws: WSClient,
  qc: QueryClient,
): () => void {
  const unsubProjectEngineeringUpdated = ws.on("project_engineering:updated", (p) => {
    const { project_id } = p as ProjectEngineeringUpdatedPayload;
    const wsId = getCurrentWsId();
    if (wsId && project_id) {
      refreshEngineeringIssueTables(qc, wsId, project_id);
      qc.invalidateQueries({ queryKey: engineeringProjectKeys.engineeringDecisionIssues(wsId, project_id) });
      qc.invalidateQueries({ queryKey: engineeringProjectKeys.engineeringConfig(wsId, project_id) });
    }
  });

  // A project lead or workspace manager change can change which mention wins.
  const unsubLead = ws.on("project:updated", (p) => {
    const wsId = getCurrentWsId();
    const id = (p as ProjectUpdatedPayload).project?.id;
    if (wsId && id) qc.invalidateQueries({ queryKey: engineeringProjectKeys.engineeringDecisionIssues(wsId, id) });
  });
  const refreshManagers = () => {
    const wsId = getCurrentWsId();
    if (wsId) qc.invalidateQueries({ queryKey: engineeringProjectKeys.engineeringDecisionRoot(wsId) });
  };
  const unsubManagers = (["member:added", "member:updated", "member:removed"] as const)
    .map((event) => ws.on(event, refreshManagers));
  const unsubResolutions = (["comment:resolved", "comment:unresolved"] as const)
    .map((event) => ws.on(event, (p) => refreshEngineeringQuestions(qc, p as CommentUpdatedPayload)));

  const unsubProjectBaselineChanged = ws.on("project_baseline:changed", (p) => {
    const { project_id } = p as ProjectBaselineChangedPayload;
    const wsId = getCurrentWsId();
    if (wsId && project_id) {
      qc.invalidateQueries({ queryKey: engineeringProjectKeys.wikiRoot(wsId, project_id) });
    }
  });

  const unsubProjectBaselineCommentChanged = ws.on("project_baseline_comment:changed", (p) => {
    const { project_id, page_id, thread_id } = p as ProjectBaselineCommentChangedPayload;
    const wsId = getCurrentWsId();
    if (wsId && project_id) {
      qc.invalidateQueries({ queryKey: engineeringProjectKeys.wikiThreads(wsId, project_id, page_id) });
      qc.invalidateQueries({ queryKey: engineeringProjectKeys.wikiThread(wsId, project_id, thread_id) });
      qc.invalidateQueries({ queryKey: engineeringProjectKeys.wikiIssueRefs(wsId, project_id) });
      qc.invalidateQueries({ queryKey: engineeringProjectKeys.wikiGraph(wsId, project_id) });
      // Only page reads carrying the affected footer need refreshing. Tree and
      // task context never acquire a dependency on comment contents or counts.
      qc.invalidateQueries({ queryKey: engineeringProjectKeys.wikiRoot(wsId, project_id), predicate: (query) => {
        const data = query.state.data;
        return query.queryKey[4] === "page" && typeof data === "object" && data !== null &&
          "page" in data && typeof data.page === "object" && data.page !== null && "id" in data.page && data.page.id === page_id;
      } });
    }
  });

  return () => {
    unsubProjectEngineeringUpdated();
    unsubLead();
    for (const unsub of [...unsubManagers, ...unsubResolutions]) unsub();
    unsubProjectBaselineChanged();
    unsubProjectBaselineCommentChanged();
  };
}

export function refreshEngineeringQuestions(
  qc: QueryClient,
  payload: CommentCreatedPayload | CommentUpdatedPayload | CommentDeletedPayload,
) {
  const comment = "comment" in payload ? payload.comment : undefined;
  const issueId = "issue_id" in payload ? payload.issue_id : comment?.issue_id;
  const wsId = getCurrentWsId();
  if (!wsId || !issueId) return;

  // A new question can add an issue. Other edits can change the selected
  // mention or root only for an issue already in the queue.
  const queryKey = engineeringProjectKeys.engineeringDecisionRoot(wsId);
  if (comment?.question) {
    qc.invalidateQueries({ queryKey });
    return;
  }
  for (const [key, data] of qc.getQueriesData<{ issues: EngineeringPendingIssue[] }>({ queryKey })) {
    if (data?.issues.some((issue) => issue.id === issueId)) qc.invalidateQueries({ queryKey: key });
  }
}
