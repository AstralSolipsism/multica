package handler

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/daemonws"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) storeWSHeartbeatExtras(ctx context.Context, runtimeID string, leaseState daemonws.RuntimeLeaseState, req DaemonHeartbeatRequest) {
	if req.PlanQuota != nil {
		// The conditional plan_quota update needs only the row id plus the
		// workspace id for the change broadcast; both are already known from
		// the connection lease, so no agent_runtime reload is needed.
		if runtimeUUID, parseErr := util.ParseUUID(runtimeID); parseErr == nil {
			h.storeHeartbeatPlanQuota(ctx, db.AgentRuntime{
				ID:          runtimeUUID,
				WorkspaceID: parseUUID(leaseState.WorkspaceID),
			}, req.PlanQuota)
		}
	}

	// Host metrics need no runtime row reload: the machine is identified by
	// the lease's workspace plus the lease's daemon id (captured from the
	// runtime row at connection time — the authenticated identity carries no
	// daemon id when the daemon heartbeats with a user PAT).
	h.storeHeartbeatMetrics(ctx, leaseState.WorkspaceID, leaseState.DaemonID, req.Metrics)
	h.storeHeartbeatThinkingAdapt(ctx, leaseState.WorkspaceID, leaseState.DaemonID, req.ThinkingAdapt)
}

func (h *Handler) storeHTTPHeartbeatExtras(ctx context.Context, rt db.AgentRuntime, req DaemonHeartbeatRequest) {
	// Observational extras ride the beat but must never affect its outcome:
	// the helpers swallow validation/persistence failures internally.
	h.storeHeartbeatPlanQuota(ctx, rt, req.PlanQuota)
	h.storeHeartbeatMetrics(ctx, uuidToString(rt.WorkspaceID), rt.DaemonID.String, req.Metrics)
	h.storeHeartbeatThinkingAdapt(ctx, uuidToString(rt.WorkspaceID), rt.DaemonID.String, req.ThinkingAdapt)
}

func (h *Handler) applyIssueSessionGap(r *http.Request, task *db.AgentTaskQueue, resp *AgentTaskResponse, priorSessionID pgtype.Text, priorErr error, threadScoped bool) {
	// Compare before runtime gating: a session on another runtime is
	// unavailable locally, but was not excluded by the resume filters.
	if priorErr == nil || errors.Is(priorErr, pgx.ErrNoRows) {
		if latest, err := h.Queries.GetLatestIssueSessionCandidate(r.Context(), db.GetLatestIssueSessionCandidateParams{
			AgentID:         task.AgentID,
			IssueID:         task.IssueID,
			ThreadScoped:    threadScoped,
			CommentThreadID: task.CommentThreadID,
		}); err == nil && latest.SessionID != priorSessionID {
			resp.PriorSessionResumeUnavailable = true
			if errors.Is(priorErr, pgx.ErrNoRows) && requestHasClientCapability(r, protocol.DaemonCapabilityCheckoutKeepsWorkV1) {
				resp.PriorWorkDir = latest.WorkDir.String
			}
		}
	}
}

func (h *Handler) applyChatSessionHistory(ctx context.Context, task *db.AgentTaskQueue, sessionID pgtype.UUID, resp *AgentTaskResponse) {
	contextRevision := pgtype.Int8{}
	if task.ChannelContextRevision.Valid {
		contextRevision = task.ChannelContextRevision
	}
	latest, latestErr := h.Queries.GetLatestChatSessionCandidate(ctx, db.GetLatestChatSessionCandidateParams{
		ChatSessionID:          sessionID,
		ChannelContextRevision: contextRevision,
	})
	// A complete chat pointer can still name an older healthy session,
	// or a poisoned session left by a server predating the fail-time clear.
	// Disclose the gap in either case, retaining the workdir.
	if latestErr == nil && (latest.Retired || (latest.Status == "failed" && service.ResumeUnsafeFailure(latest.FailureReason.String, latest.Error.String))) {
		resp.PriorSessionResumeUnavailable = true
		if resp.PriorSessionID == latest.SessionID.String {
			resp.PriorSessionID = ""
		}
	}
	// GetLastChatTaskSession currently has exactly two consumers: the
	// prior session and prior workdir fields. Keep this guard coupled to
	// both so adding a third consumer cannot silently skip its fallback.
	// Context-scoped channel tasks always resolve both fields from task
	// rows in their own generation; the Chat-wide pointer may belong to a
	// different generation when independent debounce timers race.
	if task.ChannelContextRevision.Valid || chatSessionResumeFallbackNeeded(resp.PriorSessionID, resp.PriorWorkDir) {
		h.Metrics.RecordChatClaimSessionFallbackNeeded()
		started := time.Now()
		prior, err := h.Queries.GetLastChatTaskSession(ctx, db.GetLastChatTaskSessionParams{
			ChatSessionID:          sessionID,
			ChannelContextRevision: contextRevision,
		})
		h.Metrics.ObserveChatClaimLastSessionQuery(time.Since(started).Seconds())
		if (err == nil || errors.Is(err, pgx.ErrNoRows)) && latestErr == nil && latest.SessionID != prior.SessionID {
			resp.PriorSessionResumeUnavailable = true
		}
		switch {
		case err == nil && prior.SessionID.Valid:
			h.Metrics.RecordChatClaimSessionFallbackHit()
			if resp.PriorSessionID == "" && prior.RuntimeID == task.RuntimeID {
				resp.PriorSessionID = prior.SessionID.String
			}
			if prior.WorkDir.Valid && resp.PriorWorkDir == "" {
				resp.PriorWorkDir = prior.WorkDir.String
			}
		case errors.Is(err, pgx.ErrNoRows):
			h.Metrics.RecordChatClaimSessionFallbackMiss()
		case err == nil:
			// Defensive only: the SQL excludes NULL session ids, but
			// preserve miss semantics if that contract ever changes.
			h.Metrics.RecordChatClaimSessionFallbackMiss()
		default:
			h.Metrics.RecordChatClaimSessionFallbackError()
		}
	}

	// MUL-5305: continuity-gap disclosure is independent of whether
	// either pointer field needed fallback, so this query stays
	// unconditional for non-force-fresh chat claims.
	started := time.Now()
	missing, err := h.Queries.GetLatestChatTaskRolloutMissing(ctx, db.GetLatestChatTaskRolloutMissingParams{
		ChatSessionID:          sessionID,
		ChannelContextRevision: contextRevision,
	})
	h.Metrics.ObserveChatClaimRolloutMissingQuery(time.Since(started).Seconds())
	if err == nil && missing {
		resp.PriorSessionResumeUnavailable = true
	}
}

func (h *Handler) gateTipChatClaim(ctx context.Context, task *db.AgentTaskQueue, sessionID, ownerID pgtype.UUID) *claimBuildFailure {
	visible, accessErr := h.labrastroTipChatVisible(ctx, sessionID, projectaccess.RunPrincipals(*task, ownerID)...)
	if accessErr != nil {
		return h.rejectClaimSourceLoad(ctx, task, accessErr, "chat source access", uuidToString(sessionID))
	}
	if !visible {
		return &claimBuildFailure{
			outcome: "error_chat_source_access", status: http.StatusForbidden, message: "chat source access revoked",
		}
	}
	return nil
}
