package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/followup"
	"github.com/multica-ai/multica/server/internal/middleware"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// The project lead is the default decider only in the absence of an explicit
// list. The lead of the workbench chat and the Wiki binding grant no such role.
func (a *wikiAgentRequest) agentDecider() bool {
	return a.actor.kind == "agent" && len(a.config.DeciderMemberIds) == 0 &&
		a.project.LeadType.String == "agent" && a.project.LeadID == a.actor.id
}

func (h *Handler) wikiTask(ctx context.Context, a *wikiAgentRequest, write bool) (db.AgentTaskQueue, followup.WikiTurn, error) {
	var turn followup.WikiTurn
	task, err := a.q.GetAgentTask(ctx, a.actor.task)
	if err != nil {
		return task, turn, err
	}
	c := a.binding
	if !task.OriginatorUserID.Valid || !task.ChatInputTaskID.Valid || task.AgentID != a.actor.id ||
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

func (h *Handler) wikiExecutor(ctx context.Context, a *wikiAgentRequest) (db.AgentTaskQueue, error) {
	if !a.agentDecider() {
		return db.AgentTaskQueue{}, baselineError(403, "engineering_not_decider")
	}
	task, turn, err := h.wikiTask(ctx, a, true)
	if err == nil && (turn.Check || turn.Proposal != nil) {
		err = baselineError(403, "wiki_agent_proposal_required")
	}
	return task, err
}

// Only isolated runs need the additional binding and turn fence. Ordinary
// issue and impact writers retain their existing authorization.
func (h *Handler) checkWikiExecution(r *http.Request, s *engineeringState, actor baselineActor) error {
	run, _ := middleware.TaskRunFromContext(r.Context())
	if !run.IsolatedWikiTurn {
		return nil
	}
	c, err := s.q.GetWikiAgent(r.Context(), db.GetWikiAgentParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		return err
	}
	_, err = h.wikiExecutor(r.Context(), &wikiAgentRequest{s, actor, c})
	return err
}

// An agent attests to the instruction. The member's conversation input is
// evidence, never a credential or a substituted signature.
func (a *wikiAgentRequest) memberInstruction(ctx context.Context, task db.AgentTaskQueue, input pgtype.UUID) error {
	source, err := a.q.GetAgentTask(ctx, input)
	if err != nil {
		return err
	}
	var turn followup.WikiTurn
	if source.ID != source.ChatInputTaskID || source.ChatSessionID != task.ChatSessionID || source.OriginatorUserID != task.OriginatorUserID ||
		json.Unmarshal(source.Context, &turn) != nil || turn.Check || turn.Proposal != nil || turn.Epoch != a.binding.BindingEpoch {
		return baselineError(403, "invalid_decision_source")
	}
	member, err := a.q.LabrastroLockEngineeringMember(ctx, db.LabrastroLockEngineeringMemberParams{WorkspaceID: a.project.WorkspaceID, UserID: source.OriginatorUserID})
	if err != nil {
		return err
	}
	if !a.memberDecider(member) {
		return baselineError(403, "engineering_not_decider")
	}
	return nil
}

func (h *Handler) authorizeWikiBinding(r *http.Request, q *db.Queries, issue db.Issue, actor baselineActor) error {
	project, err := q.GetProjectInWorkspace(r.Context(), db.GetProjectInWorkspaceParams{WorkspaceID: issue.WorkspaceID, ID: issue.ProjectID})
	if err != nil {
		return err
	}
	config, err := q.LabrastroGetEngineering(r.Context(), db.LabrastroGetEngineeringParams{WorkspaceID: issue.WorkspaceID, ProjectID: issue.ProjectID})
	if err != nil {
		return err
	}
	return h.checkWikiExecution(r, &engineeringState{q: q, project: project, config: config}, actor)
}
