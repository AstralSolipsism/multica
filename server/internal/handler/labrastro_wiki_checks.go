package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/followup"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const wikiCheckConclusionMaxRunes = 240

type wikiCheckLatestSummary struct {
	TaskID     string   `json:"task_id"`
	InputID    string   `json:"input_id"`
	Status     string   `json:"status"`
	Attempt    int32    `json:"attempt"`
	CreatedAt  string   `json:"created_at"`
	Sources    []string `json:"sources"`
	Conclusion string   `json:"conclusion"`
}

type wikiCheckSummaryItem struct {
	ProjectID              string                  `json:"project_id"`
	ProjectTitle           string                  `json:"project_title"`
	ProjectIcon            *string                 `json:"project_icon"`
	WikiAgentID            string                  `json:"wiki_agent_id"`
	BindingEpoch           int64                   `json:"binding_epoch"`
	CheckinEnabled         bool                    `json:"checkin_enabled"`
	CheckinIntervalSeconds int32                   `json:"checkin_interval_seconds"`
	LastCheckedAt          *string                 `json:"last_checked_at"`
	CheckTaskID            *string                 `json:"check_task_id"`
	Failures               int32                   `json:"failures"`
	NeedsAttention         bool                    `json:"needs_attention"`
	CanManage              bool                    `json:"can_manage"`
	LatestCheck            *wikiCheckLatestSummary `json:"latest_check"`
}

func (h *Handler) RegisterLabrastroWikiCheckSummaryRoutes(r chi.Router) {
	r.Get("/api/engineering/wiki-checks", h.listWorkspaceWikiChecks)
}

func (h *Handler) listWorkspaceWikiChecks(w http.ResponseWriter, r *http.Request) {
	wsID := h.resolveWorkspaceID(r)
	wsUUID, err := util.ParseUUID(wsID)
	if err != nil {
		writeEngineeringError(w, baselineError(http.StatusBadRequest, "invalid_workspace_id"))
		return
	}
	actor, err := engineeringActor(r)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, wsID)
	if !ok {
		return
	}
	ctx := r.Context()
	rows, err := h.Queries.ListWorkspaceWikiChecks(ctx, db.ListWorkspaceWikiChecksParams{
		WorkspaceID: wsUUID,
		HiddenIds:   hidden.Param(),
	})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}

	var (
		hasMember   bool
		caller      db.Member
		memberCache = make(map[pgtype.UUID]db.Member)
		agentCache  = make(map[pgtype.UUID]db.Agent)
	)
	if actor.kind == "member" {
		if m, mErr := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
			WorkspaceID: wsUUID,
			UserID:      actor.id,
		}); mErr == nil {
			caller = m
			hasMember = true
			memberCache[actor.id] = m
		} else if !errors.Is(mErr, pgx.ErrNoRows) {
			writeEngineeringError(w, mErr)
			return
		}
	}

	items := make([]wikiCheckSummaryItem, 0, len(rows))
	for _, row := range rows {
		canManage := false
		if hasMember {
			canManage, err = wikiCheckCanManage(ctx, h.Queries, wsUUID, caller, row, memberCache, agentCache)
			if err != nil {
				writeEngineeringError(w, err)
				return
			}
		}
		items = append(items, projectWikiCheckSummary(row, canManage))
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func wikiCheckCanManage(
	ctx context.Context,
	q *db.Queries,
	wsUUID pgtype.UUID,
	caller db.Member,
	row db.ListWorkspaceWikiChecksRow,
	memberCache map[pgtype.UUID]db.Member,
	agentCache map[pgtype.UUID]db.Agent,
) (bool, error) {
	if caller.Role == "owner" {
		return true, nil
	}
	if !roleAllowed(caller.Role, "admin", "member") {
		return false, nil
	}
	var deciderID pgtype.UUID
	if row.ProjectLeadType.String == "member" && row.ProjectLeadID.Valid {
		lead, ok := memberCache[row.ProjectLeadID]
		if !ok {
			loaded, err := q.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
				WorkspaceID: wsUUID,
				UserID:      row.ProjectLeadID,
			})
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return false, err
			}
			lead = loaded
			memberCache[row.ProjectLeadID] = lead
		}
		if roleAllowed(lead.Role, "owner", "admin", "member") {
			deciderID = lead.UserID
		}
	}
	if !deciderID.Valid {
		switch row.ProjectCreatorType.String {
		case "member":
			deciderID = row.ProjectCreatorID
		case "agent":
			agent, ok := agentCache[row.ProjectCreatorID]
			if !ok {
				loaded, err := q.GetAgent(ctx, row.ProjectCreatorID)
				if err != nil && !errors.Is(err, pgx.ErrNoRows) {
					return false, err
				}
				agent = loaded
				agentCache[row.ProjectCreatorID] = agent
			}
			if agent.WorkspaceID == wsUUID {
				deciderID = agent.OwnerID
			}
		}
	}
	return caller.UserID == deciderID, nil
}

// projectWikiCheckSummary maps one DB row into the read-only automation summary.
// Conclusion text is strictly gated: only completed runs with non-empty answers
// expose a conclusion preview. Partial text on failed/running/cancelled turns is
// never surfaced as a conclusion.
func projectWikiCheckSummary(row db.ListWorkspaceWikiChecksRow, canManage bool) wikiCheckSummaryItem {
	item := wikiCheckSummaryItem{
		ProjectID:              uuidToString(row.ProjectID),
		ProjectTitle:           row.ProjectTitle,
		ProjectIcon:            textToPtr(row.ProjectIcon),
		WikiAgentID:            uuidToString(row.WikiAgentID),
		BindingEpoch:           row.BindingEpoch,
		CheckinEnabled:         row.CheckinEnabled,
		CheckinIntervalSeconds: row.CheckinIntervalSeconds,
		LastCheckedAt:          timestampToPtr(row.LastCheckedAt),
		CheckTaskID:            uuidToPtr(row.CheckTaskID),
		Failures:               row.Failures,
		NeedsAttention:         row.Failures >= 3,
		CanManage:              canManage,
	}
	if !row.LatestCheckTaskID.Valid || !row.LatestCheckInputID.Valid {
		return item
	}
	var turn followup.WikiTurn
	if err := json.Unmarshal(row.LatestCheckContext, &turn); err != nil || len(turn.Sources) == 0 {
		return item
	}
	createdAt := ""
	if ptr := timestampToPtr(row.LatestCheckCreatedAt); ptr != nil {
		createdAt = *ptr
	}
	conclusion := ""
	if row.LatestCheckStatus == "completed" {
		if trimmed := strings.TrimSpace(row.LatestCheckAnswer); trimmed != "" {
			conclusion = truncateRunesWithEllipsis(trimmed, wikiCheckConclusionMaxRunes)
		}
	}
	item.LatestCheck = &wikiCheckLatestSummary{
		TaskID:     uuidToString(row.LatestCheckTaskID),
		InputID:    uuidToString(row.LatestCheckInputID),
		Status:     row.LatestCheckStatus,
		Attempt:    row.LatestCheckAttempt,
		CreatedAt:  createdAt,
		Sources:    turn.Sources,
		Conclusion: conclusion,
	}
	return item
}
