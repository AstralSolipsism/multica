package handler

import (
	"context"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/followup"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type wikiPermissions struct {
	Revision int64 `json:"revision"`
	Decide   bool  `json:"can_decide"`
	Execute  bool  `json:"can_execute"`
	last     db.ProjectWikiAgentPermission
}

func (a *wikiAgentRequest) permissionReceipt(ctx context.Context, rev int64) (db.ProjectWikiAgentPermission, error) {
	return a.q.GetWikiPermission(ctx, db.GetWikiPermissionParams{WorkspaceID: a.project.WorkspaceID, ProjectID: a.project.ID, Rev: rev})
}

// Only projects with no explicit policy retain the lead default. A zero
// grant and a change of binding both leave a revision, never a missing list.
func (a *wikiAgentRequest) permissions(ctx context.Context) (wikiPermissions, error) {
	last, err := a.permissionReceipt(ctx, 0)
	c := a.binding
	if errors.Is(err, pgx.ErrNoRows) {
		lead := c.WikiAgentID.Valid && len(a.config.DeciderMemberIds) == 0 && a.project.LeadType.String == "agent" && a.project.LeadID == c.WikiAgentID
		return wikiPermissions{Decide: lead, Execute: lead}, nil
	}
	if err != nil {
		return wikiPermissions{}, err
	}
	p := wikiPermissions{Revision: last.Revision}
	if last.BindingEpoch == c.BindingEpoch && last.AgentID == c.WikiAgentID {
		p.Decide, p.Execute, p.last = last.CanDecide, last.CanExecute, last
	}
	return p, nil
}

// A grant can be used in the same utterance. Other in-flight turns cannot
// acquire rights from a later grant, even after a revoke/grant cycle.
func (p wikiPermissions) checkTurn(task db.AgentTaskQueue, t followup.WikiTurn) error {
	if t.Check || t.Proposal != nil {
		return baselineError(403, "wiki_agent_proposal_required")
	}
	if p.Revision != t.PermissionRevision && p.last.InputID != task.ChatInputTaskID {
		return baselineError(403, "wiki_permission_changed")
	}
	return nil
}

func (h *Handler) setWikiPermissions(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest) error {
	var req struct {
		Epoch   int64       `json:"binding_epoch"`
		Base    *int64      `json:"base_revision"`
		Decide  *bool       `json:"can_decide"`
		Execute *bool       `json:"can_execute"`
		Input   pgtype.UUID `json:"input_id"`
	}
	if !decodeEngineering(w, r, &req) {
		return nil
	}
	ctx, c := r.Context(), a.binding
	if !c.WikiAgentID.Valid || req.Epoch != c.BindingEpoch {
		return baselineError(403, "wiki_agent_epoch_stale")
	}
	if req.Base == nil || req.Decide == nil || req.Execute == nil {
		return baselineError(422, "invalid_wiki_permissions")
	}
	p, err := a.permissions(ctx)
	if err != nil {
		return err
	}
	member := a.member
	if a.actor.kind == "agent" {
		task, t, err := h.wikiTask(ctx, a, true)
		if err != nil {
			return err
		}
		if !t.ProjectConversation || p.checkTurn(task, t) != nil || task.ChatInputTaskID != req.Input {
			return baselineError(403, "invalid_permission_source")
		}
		member, err = a.instructionMember(ctx, task, req.Input)
		if err != nil {
			return err
		}
	} else if req.Input.Valid {
		return baselineError(400, "invalid_request")
	}
	if !IsWorkspaceAdmin(member.Role) {
		return baselineError(403, "engineering_permission_denied")
	}
	if req.Input.Valid && req.Input == p.last.InputID {
		if p.Decide != *req.Decide || p.Execute != *req.Execute {
			return baselineError(409, "wiki_permission_conflict")
		}
		writeJSON(w, 200, p.last)
		return nil
	}
	if p.Revision != *req.Base {
		return baselineError(409, "wiki_permission_conflict")
	}
	receipt, err := a.q.SetWikiPermission(ctx, db.SetWikiPermissionParams{
		WorkspaceID: c.WorkspaceID, ProjectID: c.ProjectID, Revision: p.Revision + 1, BindingEpoch: c.BindingEpoch,
		AgentID: c.WikiAgentID, CanDecide: *req.Decide, CanExecute: *req.Execute,
		MemberID: member.UserID, InputID: req.Input, TaskID: a.actor.task,
	})
	if err != nil {
		return err
	}
	if err = a.tx.Commit(ctx); err != nil {
		return err
	}
	writeJSON(w, 200, receipt)
	return nil
}
