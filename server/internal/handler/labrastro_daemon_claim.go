package handler

import (
	"context"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/daemonws"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) storeWSHeartbeatExtras(ctx context.Context, runtimeID string, leaseState daemonws.RuntimeLeaseState, req protocol.DaemonHeartbeatRequestPayload) {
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
}

func (h *Handler) storeHTTPHeartbeatExtras(ctx context.Context, rt db.AgentRuntime, req protocol.HeartbeatExtras) {
	// Observational extras ride the beat but must never affect its outcome:
	// the helpers swallow validation/persistence failures internally.
	h.storeHeartbeatPlanQuota(ctx, rt, req.PlanQuota)
	h.storeHeartbeatMetrics(ctx, uuidToString(rt.WorkspaceID), rt.DaemonID.String, req.Metrics)
}

func (h *Handler) applyIssueSessionGap(r *http.Request, task *db.AgentTaskQueue, resp *AgentTaskResponse, priorSessionID pgtype.Text, priorErr error) {
	// Compare before runtime gating: a session on another runtime is
	// unavailable locally, but was not excluded by the resume filters.
	if priorErr == nil || errors.Is(priorErr, pgx.ErrNoRows) {
		if latest, err := h.Queries.GetLatestIssueSessionCandidate(r.Context(), db.GetLatestIssueSessionCandidateParams{
			AgentID: task.AgentID,
			IssueID: task.IssueID,
		}); err == nil && latest.SessionID != priorSessionID {
			resp.PriorSessionResumeUnavailable = true
			if errors.Is(priorErr, pgx.ErrNoRows) && requestHasClientCapability(r, protocol.DaemonCapabilityCheckoutKeepsWorkV1) {
				resp.PriorWorkDir = latest.WorkDir.String
			}
		}
	}
}

// chatSessionCandidate is the newest terminal session of a chat generation
// before the resume filters GetLastChatTaskSession apply. A failed lookup
// leaves ok false and every gap check is skipped.
type chatSessionCandidate struct {
	row db.GetLatestChatSessionCandidateRow
	ok  bool
}

// applyChatSessionCandidateGap inspects the newest session even when the chat
// pointer is complete: it may still name an older healthy session after a
// newer one was retired or ended in a failure the resume filters exclude.
// Disclose the gap and drop a pointer to the excluded session, retaining the
// workdir. The candidate is returned for discloseFallbackGap.
func (h *Handler) applyChatSessionCandidateGap(ctx context.Context, task *db.AgentTaskQueue, sessionID pgtype.UUID, contextRevision pgtype.Int8, resp *AgentTaskResponse) chatSessionCandidate {
	latest, err := h.Queries.GetLatestChatSessionCandidate(ctx, db.GetLatestChatSessionCandidateParams{
		AgentID:                task.AgentID,
		ChatSessionID:          sessionID,
		ChannelContextRevision: contextRevision,
	})
	if err == nil && (latest.Retired || (latest.Status == "failed" && service.ResumeUnsafeFailure(latest.FailureReason.String, latest.Error.String))) {
		resp.PriorSessionResumeUnavailable = true
		if resp.PriorSessionID == latest.SessionID.String {
			resp.PriorSessionID = ""
		}
	}
	return chatSessionCandidate{row: latest, ok: err == nil}
}

// discloseFallbackGap flags a fallback that landed on an older session than
// the generation's newest candidate.
func (c chatSessionCandidate) discloseFallbackGap(priorErr error, prior pgtype.Text, resp *AgentTaskResponse) {
	if (priorErr == nil || errors.Is(priorErr, pgx.ErrNoRows)) && c.ok && c.row.SessionID != prior {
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
