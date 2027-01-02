package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/followup"
	"github.com/multica-ai/multica/server/internal/middleware"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) wikiTask(ctx context.Context, a *wikiAgentRequest, write bool) (db.AgentTaskQueue, followup.WikiTurn, error) {
	var turn followup.WikiTurn
	task, err := a.q.GetAgentTask(ctx, a.actor.task)
	if err != nil {
		return task, turn, err
	}
	c := a.binding
	if task.Status == "cancelled" || !task.OriginatorUserID.Valid || !task.ChatInputTaskID.Valid || task.AgentID != a.actor.id ||
		task.AgentID != c.WikiAgentID || task.ChatSessionID != c.ChatSessionID || json.Unmarshal(task.Context, &turn) != nil ||
		!turn.Isolated || turn.Epoch != c.BindingEpoch || turn.Project != c.ProjectID.String() {
		return task, turn, baselineError(403, "wiki_agent_epoch_stale")
	}
	if _, err = h.wikiRequester(ctx, a.engineeringState, c, task.OriginatorUserID); err != nil {
		return task, turn, err
	}
	if write && !turn.Check {
		current, err := a.q.WikiInputCurrent(ctx, db.WikiInputCurrentParams{
			ChatSessionID: c.ChatSessionID, OriginatorUserID: task.OriginatorUserID,
			Epoch: strconv.FormatInt(c.BindingEpoch, 10), ChatInputTaskID: task.ChatInputTaskID,
		})
		if err != nil {
			return task, turn, err
		}
		if !current {
			return task, turn, baselineError(409, "wiki_input_superseded")
		}
	}
	return task, turn, nil
}

func (h *Handler) wikiExecutor(ctx context.Context, a *wikiAgentRequest) (db.AgentTaskQueue, wikiPermissions, error) {
	task, turn, err := h.wikiTask(ctx, a, true)
	if err != nil {
		return task, wikiPermissions{}, err
	}
	p, err := a.permissions(ctx)
	if err == nil {
		err = p.checkTurn(task, turn)
	}
	return task, p, err
}

// Only isolated runs need the additional binding and turn fence. Ordinary
// issue and impact writers retain their existing authorization.
func (h *Handler) checkWikiExecution(r *http.Request, s *engineeringState, actor baselineActor, input pgtype.UUID) error {
	run, _ := middleware.TaskRunFromContext(r.Context())
	if !run.IsolatedWikiTurn {
		if input.Valid {
			return baselineError(400, "invalid_request")
		}
		return nil
	}
	a, err := s.wikiRequest(r.Context(), actor)
	if err != nil {
		return err
	}
	task, p, err := h.wikiExecutor(r.Context(), a)
	if err != nil {
		return err
	}
	if !p.Execute && (!input.Valid || input == p.last.InputID) {
		return baselineError(403, "wiki_execution_denied")
	}
	if input.Valid {
		return a.authorizeInstruction(r.Context(), task, input)
	}
	return nil
}

type decisionSource struct {
	Input  pgtype.UUID `json:"decision_input_id"`
	Reason string      `json:"decision_reason"`
}

type wikiDecision struct {
	baselineActor
	member, input pgtype.UUID
	reason        pgtype.Text
}

// Proposal decisions and manual activation have the same signing rules.
// A member signs directly. An agent cites either the member's instruction
// or the facts behind its own decision, never both.
func (h *Handler) signWikiDecision(ctx context.Context, a *wikiAgentRequest, source decisionSource) (wikiDecision, error) {
	d := wikiDecision{baselineActor: a.actor}
	if a.actor.kind == "member" {
		if !a.decider() {
			return d, baselineError(403, "engineering_not_decider")
		}
		if source.Input.Valid || source.Reason != "" {
			return d, baselineError(400, "invalid_request")
		}
		return d, nil
	}
	task, p, err := h.wikiExecutor(ctx, a)
	if err != nil {
		return d, err
	}
	// A grant or revocation cannot double as a one-off instruction for
	// the very right it withheld. A fresh instruction stands on its own.
	if !p.Decide && (!source.Input.Valid || source.Input == p.last.InputID) {
		return d, baselineError(403, "engineering_not_decider")
	}
	reason := strings.TrimSpace(source.Reason)
	if source.Input.Valid == (reason != "") || !wikiChangeSummaryValid(&reason) {
		return d, baselineError(422, "invalid_decision_source")
	}
	if source.Input.Valid {
		if err := a.authorizeInstruction(ctx, task, source.Input); err != nil {
			return d, err
		}
		d.input, d.member = source.Input, task.OriginatorUserID
	} else {
		d.reason = pgtype.Text{String: reason, Valid: true}
	}
	return d, nil
}

// A one-off instruction is traceable through the execution task, including
// retries. A later turn cannot revive an unfinished order from an older input.
func (a *wikiAgentRequest) authorizeInstruction(ctx context.Context, task db.AgentTaskQueue, input pgtype.UUID) error {
	if task.ChatInputTaskID != input {
		return baselineError(403, "invalid_decision_source")
	}
	member, err := a.instructionMember(ctx, task, input)
	if err != nil {
		return err
	}
	if !a.memberDecider(member) {
		return baselineError(403, "engineering_not_decider")
	}
	return nil
}

// An agent attests to the instruction. The member's conversation input is
// evidence, never a credential or a substituted signature.
func (a *wikiAgentRequest) instructionMember(ctx context.Context, task db.AgentTaskQueue, input pgtype.UUID) (db.Member, error) {
	source, err := a.q.GetAgentTask(ctx, input)
	if err != nil {
		return db.Member{}, err
	}
	var turn followup.WikiTurn
	if source.Status == "cancelled" || source.ID != source.ChatInputTaskID || source.ChatSessionID != task.ChatSessionID || source.OriginatorUserID != task.OriginatorUserID ||
		json.Unmarshal(source.Context, &turn) != nil || turn.Stopped || !turn.ProjectConversation || turn.Check || turn.Proposal != nil || turn.Epoch != a.binding.BindingEpoch {
		return db.Member{}, baselineError(403, "invalid_decision_source")
	}
	return a.q.LabrastroLockEngineeringMember(ctx, db.LabrastroLockEngineeringMemberParams{WorkspaceID: a.project.WorkspaceID, UserID: source.OriginatorUserID})
}

func (h *Handler) authorizeWikiBinding(r *http.Request, q *db.Queries, issue db.Issue, actor baselineActor, input pgtype.UUID) error {
	project, err := q.GetProjectInWorkspace(r.Context(), db.GetProjectInWorkspaceParams{WorkspaceID: issue.WorkspaceID, ID: issue.ProjectID})
	if err != nil {
		return err
	}
	config, err := q.LabrastroGetEngineering(r.Context(), db.LabrastroGetEngineeringParams{WorkspaceID: issue.WorkspaceID, ProjectID: issue.ProjectID})
	if err != nil {
		return err
	}
	s := &engineeringState{q: q, project: project, config: config}
	if input.Valid {
		if s.deciderID, err = s.projectDeciderID(r.Context(), q); err != nil {
			return err
		}
	}
	return h.checkWikiExecution(r, s, actor, input)
}
