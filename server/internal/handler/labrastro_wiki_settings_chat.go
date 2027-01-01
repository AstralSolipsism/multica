package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// The task token authenticates the executor. Only a live member message in
// its own conversation can identify the person deciding this setting.
func (a *wikiAgentRequest) settingsChat(ctx context.Context, write *wikiAgentSettings) (db.WikiSettingsChatInputRow, bool, error) {
	var input db.WikiSettingsChatInputRow
	run, ok := middleware.TaskRunFromContext(ctx)
	if !ok || run.IsolatedWikiTurn || !run.OriginatorID.Valid || a.project.ArchivedAt.Valid {
		return input, false, nil
	}
	var member db.Member
	var err error
	if write != nil {
		member, err = a.q.LabrastroLockEngineeringMember(ctx, db.LabrastroLockEngineeringMemberParams{WorkspaceID: a.project.WorkspaceID, UserID: run.OriginatorID})
		if err == nil {
			locks := db.LockWikiSettingsSessionsParams{TaskID: a.actor.task}
			if write.Agent != nil {
				locks.WikiSessionID = a.binding.ChatSessionID
			}
			err = a.q.LockWikiSettingsSessions(ctx, locks)
		}
	} else {
		member, err = a.q.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{WorkspaceID: a.project.WorkspaceID, UserID: run.OriginatorID})
	}
	if err == nil {
		input, err = a.q.WikiSettingsChatInput(ctx, db.WikiSettingsChatInputParams{ID: a.actor.task, AgentID: a.actor.id, WorkspaceID: a.project.WorkspaceID})
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return db.WikiSettingsChatInputRow{}, false, nil
	}
	if err != nil {
		return input, false, err
	}
	if input.CreatorID != member.UserID {
		return db.WikiSettingsChatInputRow{}, false, nil
	}
	if input.IsProjectMain {
		chat, err := service.ProjectChatForSession(ctx, a.q, a.project, input.SessionID)
		if err != nil {
			return input, false, err
		}
		if chat.Project.ChatSessionID != input.SessionID || chat.Project.LeadAgentID != a.actor.id {
			return db.WikiSettingsChatInputRow{}, false, nil
		}
	}
	return input, a.config.Enabled && a.memberDecider(member), nil
}

func (a *wikiAgentRequest) authorizeChatSettings(ctx context.Context, req wikiAgentSettings) (db.WikiSettingsChatInputRow, *wikiSettingsReceipt, error) {
	chat, manage, err := a.settingsChat(ctx, &req)
	if err != nil {
		return chat, nil, err
	}
	if !req.Input.Valid || req.Input != chat.InputID {
		return chat, nil, baselineError(403, "invalid_decision_source")
	}
	if !manage {
		return chat, nil, baselineError(403, "engineering_not_decider")
	}
	if req.Epoch == nil {
		return chat, nil, baselineError(422, "binding_epoch_required")
	}
	if req.Agent == nil && req.Scope == nil && req.Enabled == nil && req.Interval == nil {
		return chat, nil, baselineError(400, "invalid_request")
	}
	// Check the original outcome before the epoch. A successful assignment
	// advances its own epoch, and replay must never overwrite a later edit.
	previous, err := a.settingsReceipt(ctx, req.Input)
	if errors.Is(err, pgx.ErrNoRows) {
		return chat, nil, nil
	}
	if err != nil {
		return chat, nil, err
	}
	if !reflect.DeepEqual(previous.Request, req) {
		return chat, nil, baselineError(409, "wiki_settings_conflict")
	}
	return chat, &previous, nil
}

// One message can configure several projects. Each project has one durable
// outcome, even if the daemon retries the turn under a new task ID.
func (a *wikiAgentRequest) settingsActivityID(input pgtype.UUID) pgtype.UUID {
	return pgtype.UUID{Bytes: uuid.NewSHA1(a.project.ID.Bytes, []byte("wiki-settings/"+input.String())), Valid: true}
}

type wikiSettingsReceipt struct {
	Project  pgtype.UUID       `json:"project_id"`
	Session  pgtype.UUID       `json:"source_session_id"`
	Member   pgtype.UUID       `json:"member_id"`
	Executor pgtype.UUID       `json:"agent_id"`
	Task     pgtype.UUID       `json:"task_id"`
	Input    pgtype.UUID       `json:"decision_input_id"`
	Request  wikiAgentSettings `json:"request"`
	Result   string            `json:"result"`
	Epoch    int64             `json:"binding_epoch"`
	Agent    pgtype.UUID       `json:"wiki_agent_id"`
	Scope    json.RawMessage   `json:"fact_sync_scope"`
	Enabled  bool              `json:"checkin_enabled"`
	Interval int32             `json:"checkin_interval_seconds"`
}

func (a *wikiAgentRequest) settingsReceipt(ctx context.Context, input pgtype.UUID) (wikiSettingsReceipt, error) {
	var receipt wikiSettingsReceipt
	event, err := a.q.GetActivity(ctx, a.settingsActivityID(input))
	if err != nil {
		return receipt, err
	}
	if event.WorkspaceID != a.project.WorkspaceID || event.Action != "wiki_agent_configured" {
		return receipt, pgx.ErrNoRows
	}
	err = json.Unmarshal(event.Details, &receipt)
	return receipt, err
}

func (h *Handler) getWikiSettingsReceipt(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest, input pgtype.UUID) error {
	receipt, err := a.settingsReceipt(r.Context(), input)
	if err != nil {
		return err
	}
	if a.actor.kind == "member" {
		if receipt.Member != a.actor.id {
			return pgx.ErrNoRows
		}
		if _, ok := h.gatePublicChatSessionForUser(w, r, a.actor.id.String(), a.project.WorkspaceID.String(), receipt.Session.String()); !ok {
			return nil
		}
	} else {
		chat, _, err := a.settingsChat(r.Context(), nil)
		if err != nil {
			return err
		}
		if chat.SessionID != receipt.Session || chat.CreatorID != receipt.Member {
			return pgx.ErrNoRows
		}
	}
	writeJSON(w, 200, receipt)
	return nil
}

func (a *wikiAgentRequest) recordSettings(ctx context.Context, chat db.WikiSettingsChatInputRow, req wikiAgentSettings, result string) error {
	c := a.binding
	details, err := json.Marshal(wikiSettingsReceipt{
		Project: c.ProjectID, Session: chat.SessionID, Member: chat.CreatorID, Executor: a.actor.id, Task: a.actor.task, Input: chat.InputID,
		Request: req, Result: result, Epoch: c.BindingEpoch, Agent: c.WikiAgentID, Scope: c.FactSyncScope, Enabled: c.CheckinEnabled, Interval: c.CheckinIntervalSeconds,
	})
	if err != nil {
		return err
	}
	_, err = a.q.CreateActivity(ctx, db.CreateActivityParams{
		WorkspaceID: c.WorkspaceID, ActorType: pgtype.Text{String: a.actor.kind, Valid: true}, ActorID: a.actor.id,
		Action: "wiki_agent_configured", ID: a.settingsActivityID(chat.InputID), Details: details,
	})
	return err
}
