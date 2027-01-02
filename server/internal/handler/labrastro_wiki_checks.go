package handler

import (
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
	r.With(RequireHumanActor).Get("/api/engineering/wiki-checks", h.listWorkspaceWikiChecks)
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

	if len(rows) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"items": []wikiCheckSummaryItem{}})
		return
	}

	var (
		hasMember bool
		caller    db.Member
	)
	if actor.kind == "member" {
		m, mErr := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
			WorkspaceID: wsUUID,
			UserID:      actor.id,
		})
		if mErr == nil {
			caller = m
			hasMember = true
		} else if !errors.Is(mErr, pgx.ErrNoRows) {
			writeEngineeringError(w, mErr)
			return
		}
	}

	var (
		membersByUser map[pgtype.UUID]db.Member
		agentsByID    map[pgtype.UUID]db.Agent
	)
	if hasMember && roleAllowed(caller.Role, "admin", "member") {
		members, mErr := h.Queries.ListMembers(ctx, wsUUID)
		if mErr != nil {
			writeEngineeringError(w, mErr)
			return
		}
		membersByUser = make(map[pgtype.UUID]db.Member, len(members))
		for _, m := range members {
			membersByUser[m.UserID] = m
		}
	}
	lookupMember := func(id pgtype.UUID) (db.Member, bool, error) {
		m, ok := membersByUser[id]
		return m, ok, nil
	}
	lookupAgent := func(id pgtype.UUID) (db.Agent, bool, error) {
		if agentsByID == nil {
			agents, aErr := h.Queries.ListAgentAccessRowsAnyKind(ctx, wsUUID)
			if aErr != nil {
				return db.Agent{}, false, aErr
			}
			agentsByID = make(map[pgtype.UUID]db.Agent, len(agents))
			for _, a := range agents {
				agentsByID[a.ID] = db.Agent{
					ID:          a.ID,
					WorkspaceID: wsUUID,
					OwnerID:     a.OwnerID,
				}
			}
		}
		a, ok := agentsByID[id]
		return a, ok, nil
	}

	items := make([]wikiCheckSummaryItem, 0, len(rows))
	for _, row := range rows {
		canManage := false
		if hasMember {
			if caller.Role == "owner" {
				canManage = true
			} else if roleAllowed(caller.Role, "admin", "member") {
				proj := db.Project{
					WorkspaceID: wsUUID,
					LeadType:    row.ProjectLeadType,
					LeadID:      row.ProjectLeadID,
					CreatorType: row.ProjectCreatorType,
					CreatorID:   row.ProjectCreatorID,
				}
				deciderID, dErr := projectDeciderIDWith(proj, lookupMember, lookupAgent)
				if dErr != nil {
					writeEngineeringError(w, dErr)
					return
				}
				canManage = memberIsEngineeringDecider(caller, deciderID)
			}
		}
		items = append(items, projectWikiCheckSummary(row, canManage))
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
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
