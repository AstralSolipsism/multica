package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/engineering/followup"
	"github.com/multica-ai/multica/server/internal/engineering/intentmodel"
	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) RegisterLabrastroWikiAgentRoutes(r chi.Router) {
	const base = "/api/projects/{id}/wiki-agent"
	r.Get(base, h.wikiAgent(h.getWikiAgent))
	r.Patch(base, h.wikiAgent(h.setWikiAgent))
	r.Post(base+"/permissions", h.wikiAgent(h.setWikiPermissions))
	r.Post(base+"/sessions", h.wikiAgent(h.askWikiAgent))
	r.Get(base+"/proposals", h.wikiAgent(h.listWikiProposals))
	r.Post(base+"/proposals", h.wikiAgent(h.proposeWikiChange))
	r.Post(base+"/proposals/{proposalId}/decide", h.wikiAgent(h.decideWikiChange))
}

type wikiAgentRequest struct {
	*engineeringState
	actor   baselineActor
	binding db.ProjectWikiAgentConfig
}

type wikiAgentAction func(http.ResponseWriter, *http.Request, *wikiAgentRequest) error

func (h *Handler) wikiAgent(action wikiAgentAction) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		actor, err := engineeringActor(r)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		s, ok := h.engineeringState(w, r, r.Method != http.MethodGet)
		if !ok {
			return
		}
		if s.tx != nil {
			defer s.tx.Rollback(r.Context())
		}
		if r.Method != http.MethodGet {
			if err = s.wikiRequireEnabled(); err != nil {
				writeEngineeringError(w, err)
				return
			}
		}
		if _, err = s.traceAccess(r); err != nil {
			writeEngineeringError(w, err)
			return
		}
		a, err := s.wikiRequest(r.Context(), actor)
		if err == nil {
			err = action(w, r, a)
		}
		if err != nil {
			writeEngineeringError(w, err)
		}
	}
}

func (s *engineeringState) wikiRequest(ctx context.Context, actor baselineActor) (*wikiAgentRequest, error) {
	c, err := s.q.GetWikiAgent(ctx, db.GetWikiAgentParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		c = db.ProjectWikiAgentConfig{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, FactSyncScope: []byte("[]"), CheckinIntervalSeconds: service.ProjectCheckinDefaultInterval}
	} else if err != nil {
		return nil, err
	}
	return &wikiAgentRequest{s, actor, c}, nil
}

func (a *wikiAgentRequest) decider() bool {
	return a.actor.kind == "member" && a.isDecider()
}

func (a *wikiAgentRequest) settings() map[string]any {
	c := a.binding
	return map[string]any{
		"wiki_agent_id": c.WikiAgentID, "chat_session_id": c.ChatSessionID, "binding_epoch": c.BindingEpoch,
		"fact_sync_scope": json.RawMessage(c.FactSyncScope), "checkin_enabled": c.CheckinEnabled,
		"checkin_interval_seconds": c.CheckinIntervalSeconds, "can_manage": a.config.Enabled && a.decider(),
		"last_checked_at": c.LastCheckedAt, "check_task_id": c.CheckTaskID, "failures": c.Failures, "needs_attention": c.Failures >= 3,
	}
}

func (a *wikiAgentRequest) turns(ctx context.Context, viewer, before, checkInput pgtype.UUID, limit int32) ([]db.ListWikiAgentTurnsRow, error) {
	return a.q.ListWikiAgentTurns(ctx, db.ListWikiAgentTurnsParams{
		ChatSessionID: a.binding.ChatSessionID, Epoch: strconv.FormatInt(a.binding.BindingEpoch, 10),
		OriginatorUserID: viewer, BeforeInput: before, CheckInput: checkInput, MaxTurns: limit,
	})
}

func (h *Handler) getWikiAgent(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest) error {
	if raw := r.URL.Query().Get("decision_input_id"); raw != "" {
		input, ok := parseUUIDOrBadRequest(w, raw, "decision_input_id")
		if !ok {
			return nil
		}
		return h.getWikiSettingsReceipt(w, r, a, input)
	}
	if raw := r.URL.Query().Get("permission_revision"); raw != "" {
		revision, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || revision < 1 {
			return baselineError(400, "invalid_request")
		}
		receipt, err := a.permissionReceipt(r.Context(), revision)
		if err != nil {
			return err
		}
		writeJSON(w, 200, receipt)
		return nil
	}
	p, err := a.permissions(r.Context())
	if err != nil {
		return err
	}
	out := a.settings()
	out["permissions"] = p
	c := a.binding
	turns := []map[string]any{}
	var viewer, before, checkInput pgtype.UUID
	if ref := r.URL.Query().Get("check_input"); ref != "" {
		var ok bool
		if checkInput, ok = parseUUIDOrBadRequest(w, ref, "check_input"); !ok {
			return nil
		}
	}
	if ref := r.URL.Query().Get("before"); ref != "" {
		var ok bool
		if before, ok = parseUUIDOrBadRequest(w, ref, "before"); !ok {
			return nil
		}
	}
	if a.actor.kind == "member" {
		viewer = a.actor.id
	} else if run, _ := middleware.TaskRunFromContext(r.Context()); run.IsolatedWikiTurn && a.actor.id == c.WikiAgentID {
		task, turn, err := h.wikiTask(r.Context(), a, false)
		if err != nil {
			return err
		}
		if !turn.Check {
			viewer = task.OriginatorUserID
			out["current_input_id"] = task.ChatInputTaskID
			current := p.checkTurn(task, turn) == nil
			out["can_decide"] = current && p.Decide
			out["can_execute"] = current && p.Execute
		}
	} else if !run.IsolatedWikiTurn {
		chat, manage, err := a.settingsChat(r.Context(), nil)
		if err != nil {
			return err
		}
		if chat.InputID.Valid {
			out["current_input_id"] = chat.InputID
			out["can_manage"] = manage
		}
	}
	if c.WikiAgentID.Valid && viewer.Valid {
		rows, err := a.turns(r.Context(), viewer, before, checkInput, 40)
		if err != nil {
			return err
		}
		for _, row := range rows {
			var t followup.WikiTurn
			if err = json.Unmarshal(row.Context, &t); err != nil {
				return err
			}
			if len(t.Sources) == 0 {
				continue
			}
			turns = append(turns, map[string]any{"id": row.ID, "input_id": row.ChatInputTaskID, "question": t.Question, "sources": t.Sources, "answer": row.Answer, "check": t.Check, "status": row.Status, "attempt": row.Attempt, "created_at": row.CreatedAt})
		}
	}
	out["turns"] = turns
	writeJSON(w, 200, out)
	return nil
}

type wikiAgentSettings struct {
	Input     pgtype.UUID     `json:"decision_input_id"`
	Epoch     *int64          `json:"binding_epoch"`
	IfUnbound bool            `json:"if_unbound"`
	Agent     json.RawMessage `json:"wiki_agent_id,omitempty"`
	Scope     *[]string       `json:"fact_sync_scope"`
	BaseScope *[]string       `json:"base_fact_sync_scope,omitempty"`
	Enabled   *bool           `json:"checkin_enabled"`
	Interval  *int32          `json:"checkin_interval_seconds"`
}

// The project lock covers this comparison and SaveWikiAgent. The binding
// epoch alone cannot detect a concurrent edit to the same maintainer.
func (a *wikiAgentRequest) checkFactScope(ctx context.Context, req wikiAgentSettings, changed bool) error {
	var current []string
	if err := json.Unmarshal(a.binding.FactSyncScope, &current); err != nil {
		return err
	}
	if req.BaseScope != nil {
		if !slices.Equal(*req.BaseScope, current) {
			return baselineError(409, "wiki_settings_conflict")
		}
	} else if !changed && req.Agent != nil && !slices.Equal(*req.Scope, current) {
		// Older whole-form saves echo the agent even when only the interval
		// was edited. Never restore a revoked scope from such a snapshot.
		return baselineError(409, "wiki_settings_conflict")
	}
	if changed {
		current = nil
	}
	// Keep existing rules byte-for-byte, even if their sections disappeared.
	var catalog c4Catalog
	for _, key := range *req.Scope {
		if slices.Contains(current, key) {
			continue
		}
		if catalog.refs == nil {
			var err error
			catalog, err = a.c4Catalog(ctx)
			if err != nil {
				return err
			}
		}
		if !validNewReceiptRule(catalog, key) {
			return baselineError(422, "invalid_fact_sync_scope")
		}
	}
	return nil
}

func validNewReceiptRule(catalog c4Catalog, key string) bool {
	qualified := strings.Contains(key, "#") && !strings.HasSuffix(key, "*")
	found := false
	for _, row := range catalog.clauses {
		c := catalog.refs[row.ID.String()]
		if row.ClauseKind != "markdown_section" || c.Retired || !followup.InFactScope([]string{key}, c.Page, c.Anchor) {
			continue
		}
		if !qualified {
			return true
		}
		// A page#anchor grant must identify just that section. A natural
		// heading equal to the entire key would also authorize a receipt.
		if found || c.Anchor == key {
			return false
		}
		found = true
	}
	return found
}

func (h *Handler) setWikiAgent(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest) error {
	var req wikiAgentSettings
	if !decodeEngineering(w, r, &req) {
		return nil
	}
	if req.BaseScope != nil && req.Scope == nil {
		return baselineError(400, "invalid_request")
	}
	ctx, c := r.Context(), a.binding
	manager := a.actor.id
	var chat db.WikiSettingsChatInputRow
	if a.actor.kind == "agent" {
		var previous *wikiSettingsReceipt
		var err error
		chat, previous, err = a.authorizeChatSettings(ctx, req)
		if err != nil {
			return err
		}
		if previous != nil {
			out := a.settings()
			out["result"], out["receipt"], out["can_manage"] = "replayed", previous, true
			writeJSON(w, 200, out)
			return nil
		}
		manager = chat.CreatorID
	} else {
		if !a.decider() {
			return baselineError(403, "engineering_not_decider")
		}
		if req.Input.Valid {
			return baselineError(400, "invalid_request")
		}
	}
	next := db.SaveWikiAgentParams{WorkspaceID: c.WorkspaceID, ProjectID: c.ProjectID, ChatSessionID: c.ChatSessionID, WikiAgentID: c.WikiAgentID, FactSyncScope: c.FactSyncScope, CheckinEnabled: c.CheckinEnabled, CheckinIntervalSeconds: c.CheckinIntervalSeconds}
	if req.Agent != nil {
		if err := json.Unmarshal(req.Agent, &next.WikiAgentID); err != nil {
			return baselineError(400, "invalid_wiki_agent")
		}
	}
	if req.IfUnbound {
		if req.Agent == nil || !next.WikiAgentID.Valid {
			return baselineError(400, "invalid_request")
		}
		if c.WikiAgentID.Valid {
			return h.finishWikiSettings(w, ctx, a, chat, req, "skipped", nil)
		}
	}
	if req.Epoch != nil && *req.Epoch != c.BindingEpoch {
		return baselineError(409, "wiki_settings_conflict")
	}
	changed := c.WikiAgentID != next.WikiAgentID
	if changed {
		next.FactSyncScope = []byte("[]")
		next.CheckinEnabled = false
	}
	// Legacy pages may already be visible in the Wiki tree. Both the scope
	// catalog and the initial scan need their current sections indexed.
	firstScan := changed && next.WikiAgentID.Valid && !c.LastCheckedAt.Valid
	if firstScan || (req.Scope != nil && len(*req.Scope) > 0) {
		if err := a.seedClauses(ctx); err != nil {
			return err
		}
	}
	if req.Scope != nil {
		if err := a.checkFactScope(ctx, req, changed); err != nil {
			return err
		}
		next.FactSyncScope, _ = json.Marshal(*req.Scope)
	}
	if req.Enabled != nil {
		next.CheckinEnabled = *req.Enabled
	}
	if req.Interval != nil {
		next.CheckinIntervalSeconds = *req.Interval
	}
	if !service.IsValidProjectCheckinInterval(next.CheckinIntervalSeconds) {
		return baselineError(422, "invalid_checkin_interval")
	}
	var agent db.Agent
	if next.WikiAgentID.Valid {
		var ok bool
		agent, ok = h.validateProjectLeadAgent(w, r, c.WorkspaceID, c.WorkspaceID.String(), manager.String(), next.WikiAgentID.String())
		if !ok {
			return nil
		}
		if _, err := wikiAgentAccess(ctx, a.q, a.project, agent, manager); err != nil {
			return err
		}
	} else {
		next.CheckinEnabled = false
		next.FactSyncScope = []byte("[]")
	}
	var cancelled []db.AgentTaskQueue
	if changed {
		var err error
		if err = a.q.DeleteIntentChecks(ctx, db.DeleteIntentChecksParams{WorkspaceID: c.WorkspaceID, ProjectID: c.ProjectID, PrivateOnly: true}); err != nil {
			return err
		}
		next.ChatSessionID, cancelled, err = a.swapWikiAgent(ctx, agent, manager)
		if err != nil {
			return err
		}
	}
	saved, err := a.q.SaveWikiAgent(ctx, next)
	if err != nil {
		return err
	}
	if firstScan {
		// Mark the pre-existing rule set before releasing the project lock. A
		// concurrent save between binding and the first scan must still be seen.
		signals, err := a.wikiSemanticSignals(ctx, saved, nil)
		if err != nil {
			return err
		}
		keys := make([]string, 0, len(signals))
		for _, signal := range signals {
			keys = append(keys, signal.Key)
		}
		snapshot, _ := json.Marshal(keys)
		if saved.LastCheckedAt, err = a.q.RecordWikiScan(ctx, db.RecordWikiScanParams{WorkspaceID: c.WorkspaceID, ProjectID: c.ProjectID, CheckedEvents: snapshot, Scanned: true}); err != nil {
			return err
		}
	}
	a.binding = saved
	return h.finishWikiSettings(w, ctx, a, chat, req, "applied", cancelled)
}

func (h *Handler) finishWikiSettings(w http.ResponseWriter, ctx context.Context, a *wikiAgentRequest, chat db.WikiSettingsChatInputRow, req wikiAgentSettings, result string, cancelled []db.AgentTaskQueue) error {
	out := a.settings()
	if chat.InputID.Valid {
		if err := a.recordSettings(ctx, chat, req, result); err != nil {
			return err
		}
		out["can_manage"] = true
	}
	if err := a.tx.Commit(ctx); err != nil {
		return err
	}
	if len(cancelled) > 0 {
		h.TaskService.BroadcastCancelledTasks(ctx, a.project.WorkspaceID.String(), cancelled)
	}
	if chat.InputID.Valid || req.IfUnbound {
		out["result"] = result
	}
	writeJSON(w, 200, out)
	return nil
}

func wikiAgentAccess(ctx context.Context, q *db.Queries, p db.Project, agent db.Agent, requester pgtype.UUID) (projectaccess.Hidden, error) {
	principals := []pgtype.UUID{requester}
	if agent.OwnerID.Valid {
		principals = append(principals, agent.OwnerID)
	}
	hidden, err := projectaccess.ForPrincipals(ctx, q, p.WorkspaceID, principals...)
	if err != nil {
		return hidden, err
	}
	if !hidden.CanSeeProject(p.ID) || p.ArchivedAt.Valid {
		return hidden, baselineError(403, "wiki_agent_project_denied")
	}
	return hidden, nil
}

// Like Lead swaps, serialize with claim in project/session/agent/task order.
// Every Wiki turn has isolated provider state and an immutable epoch. No
// pending input or resume pointer is transferred to the next agent.
func (a *wikiAgentRequest) swapWikiAgent(ctx context.Context, agent db.Agent, manager pgtype.UUID) (pgtype.UUID, []db.AgentTaskQueue, error) {
	c := a.binding
	id := c.ChatSessionID
	if !id.Valid {
		chat, err := a.q.CreateChatSession(ctx, db.CreateChatSessionParams{WorkspaceID: c.WorkspaceID, ProjectID: c.ProjectID, AgentID: agent.ID, CreatorID: manager, Title: "Wiki Agent"})
		return chat.ID, nil, err
	}
	// Chat writes already locked this row together with their source session.
	if a.actor.kind == "member" {
		if _, err := a.q.LockChatSessionForRuntimeBind(ctx, id); err != nil {
			return id, nil, err
		}
	}
	old, err := a.q.GetChatSession(ctx, id)
	if err != nil {
		return id, nil, err
	}
	ids := []pgtype.UUID{old.AgentID}
	if agent.ID.Valid && old.AgentID != agent.ID {
		ids = append(ids, agent.ID)
	}
	slices.SortFunc(ids, func(x, y pgtype.UUID) int { return strings.Compare(x.String(), y.String()) })
	for _, owner := range ids {
		if _, err = a.q.GetAgentForClaimUpdate(ctx, owner); err != nil {
			return id, nil, err
		}
	}
	pending, err := a.q.ListQueuedTasksForSessionByAgent(ctx, db.ListQueuedTasksForSessionByAgentParams{ChatSessionID: id, AgentID: old.AgentID})
	if err != nil {
		return id, nil, err
	}
	var cancelled []db.AgentTaskQueue
	for _, task := range pending {
		stopped, err := a.q.CancelPendingAgentTask(ctx, db.CancelPendingAgentTaskParams{ID: task.ID, ChatSessionID: id, CancelledByType: pgtype.Text{String: "system", Valid: true}})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return id, nil, err
		}
		cancelled = append(cancelled, stopped)
	}
	if err = service.SettleTerminalTaskStateDeferredAutopilot(ctx, a.q, cancelled...); err != nil {
		return id, nil, err
	}
	if agent.ID.Valid {
		if err = a.q.SetWikiSessionOwner(ctx, db.SetWikiSessionOwnerParams{ID: id, CreatorID: manager}); err != nil {
			return id, nil, err
		}
		if _, err = a.q.UpdateChatSessionAgent(ctx, db.UpdateChatSessionAgentParams{ID: id, AgentID: agent.ID, RuntimeID: agent.RuntimeID}); err != nil {
			return id, nil, err
		}
	}
	_, err = a.q.SetChatSessionArchived(ctx, db.SetChatSessionArchivedParams{ID: id, Archived: !agent.ID.Valid})
	return id, cancelled, err
}

// The project lock excludes new Wiki submissions. Keep the session, binding
// and permissions, but retire all live attempts (including deferred retries).
func (s *engineeringState) stopEngineering(ctx context.Context) ([]db.AgentTaskQueue, error) {
	ws, project := s.project.WorkspaceID, s.project.ID
	if err := s.q.CancelEngineeringChecks(ctx, db.CancelEngineeringChecksParams{WorkspaceID: ws, ProjectID: project}); err != nil {
		return nil, err
	}
	a, err := s.wikiRequest(ctx, baselineActor{})
	if err != nil || !a.binding.ChatSessionID.Valid {
		return nil, err
	}
	c := a.binding
	if _, err = s.q.LockChatSessionForRuntimeBind(ctx, c.ChatSessionID); err != nil {
		return nil, err
	}
	if c.WikiAgentID.Valid {
		if _, err = s.q.GetAgentForClaimUpdate(ctx, c.WikiAgentID); err != nil {
			return nil, err
		}
	}
	tasks, err := s.q.CancelAgentTasksByChatSession(ctx, c.ChatSessionID)
	if err != nil {
		return nil, err
	}
	if err = s.q.StopFailedWikiTurns(ctx, c.ChatSessionID); err != nil {
		return nil, err
	}
	if c.CheckTaskID.Valid {
		// An administrative stop is not a failed periodic check.
		if _, err = s.q.RecordWikiScan(ctx, db.RecordWikiScanParams{WorkspaceID: ws, ProjectID: project, CheckedEvents: c.CheckedEvents, Failures: c.Failures}); err != nil {
			return nil, err
		}
	}
	return tasks, service.SettleTerminalTaskStateDeferredAutopilot(ctx, s.q, tasks...)
}

func deleteProjectWikiAgent(ctx context.Context, q *db.Queries, workspace, project pgtype.UUID) error {
	c, err := q.GetWikiAgent(ctx, db.GetWikiAgentParams{WorkspaceID: workspace, ProjectID: project})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if c.ChatSessionID.Valid {
		chat, err := q.GetChatSession(ctx, c.ChatSessionID)
		if err != nil {
			return err
		}
		if _, err = service.DeleteChatSessionRows(ctx, q, chat); err != nil {
			return err
		}
	}
	return q.DeleteWikiAgents(ctx, db.DeleteWikiAgentsParams{WorkspaceID: workspace, ProjectID: project})
}

func (h *Handler) wikiRequester(ctx context.Context, s *engineeringState, c db.ProjectWikiAgentConfig, user pgtype.UUID) (projectaccess.Hidden, error) {
	if !c.WikiAgentID.Valid {
		return projectaccess.Hidden{}, baselineError(409, "wiki_agent_unbound")
	}
	_, hidden, err := wikiAgentForRequester(ctx, s.q, s.project, c.WikiAgentID, user)
	return hidden, err
}

// A Lead can invite the maintainer only on behalf of the turn's originator.
// Match comment dispatch: an offline runtime can still accept queued work.
func (h *Handler) includeWikiMaintainer(ctx context.Context, q *db.Queries, project db.Project, id pgtype.UUID, r *AgentTaskResponse) {
	if r.InitiatorID == "" || r.renderEngineering == nil {
		return
	}
	agent, _, err := wikiAgentForRequester(ctx, q, project, id, parseUUID(r.InitiatorID))
	if err != nil {
		return
	}
	lookup := h.runtimeLookup(obsmetrics.RuntimeLookupSourceDaemonAPI)
	lookup.Queries = q
	if verdict, err := service.AgentReadiness(ctx, lookup, agent); err != nil || verdict.Blocked() {
		return
	}
	r.ProjectDescription = r.renderEngineering(fmt.Sprintf("Wiki 维护者：%s（agent ID: %s）", engineeringContextText(agent.Name, 40), agent.ID))
}

func wikiAgentForRequester(ctx context.Context, q *db.Queries, project db.Project, id, user pgtype.UUID) (db.Agent, projectaccess.Hidden, error) {
	agent, err := q.GetAgentInWorkspace(ctx, db.GetAgentInWorkspaceParams{WorkspaceID: project.WorkspaceID, ID: id})
	if err != nil {
		return db.Agent{}, projectaccess.Hidden{}, err
	}
	if agent.ArchivedAt.Valid || !canInvokeAgentWithQueries(ctx, q, agent, "member", user.String(), "", project.WorkspaceID.String()) {
		return db.Agent{}, projectaccess.Hidden{}, baselineError(403, "wiki_agent_invoke_denied")
	}
	hidden, err := wikiAgentAccess(ctx, q, project, agent, user)
	return agent, hidden, err
}

func (h *Handler) enqueueWikiTurn(ctx context.Context, s *engineeringState, c db.ProjectWikiAgentConfig, requester pgtype.UUID, t followup.WikiTurn, details string) (db.AgentTaskQueue, error) {
	t.Project, t.Epoch, t.Isolated = c.ProjectID.String(), c.BindingEpoch, true
	raw, err := json.Marshal(t)
	if err != nil {
		return db.AgentTaskQueue{}, err
	}
	return h.TaskService.EnqueueAutomatedChatTurnTx(ctx, s.q, service.AutomatedChatTurnParams{
		ChatSessionID: c.ChatSessionID, RequesterID: requester, Content: t.Prompt(c.FactSyncScope) + "\n" + details,
		MessageKind: protocol.ChatMessageKindWakeup, TaskContext: raw, Priority: 2, ForceFreshSession: true,
	})
}

type wikiQuestion struct {
	Epoch    *int64 `json:"binding_epoch"`
	Question string `json:"question"`
}
type wikiSessionRequest struct {
	wikiQuestion
	impactRequest
	Intent *struct {
		Epoch   int64  `json:"binding_epoch"`
		Content string `json:"content_markdown"`
		Reason  string `json:"reason"`
	} `json:"intent_proposal"`
}

// The project form has no selectors, even empty or zero-valued ones.
func (q *wikiSessionRequest) UnmarshalJSON(data []byte) error {
	var selector struct {
		Page json.RawMessage `json:"page_slug"`
	}
	if err := json.Unmarshal(data, &selector); err != nil {
		return err
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if selector.Page == nil {
		return decoder.Decode(&q.wikiQuestion)
	}
	type pageQuestion wikiSessionRequest
	if err := decoder.Decode((*pageQuestion)(q)); err != nil {
		return err
	}
	if strings.TrimSpace(q.Page) == "" {
		return errors.New("empty page selector")
	}
	return nil
}

func (h *Handler) askWikiAgent(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest) error {
	if a.actor.kind != "member" {
		return baselineError(403, "wiki_agent_member_required")
	}
	var req wikiSessionRequest
	if !decodeEngineering(w, r, &req) {
		return nil
	}
	if strings.TrimSpace(req.Question) == "" || len(req.Question) > 16000 {
		return baselineError(422, "invalid_wiki_question")
	}
	ctx := r.Context()
	hidden, err := h.wikiRequester(ctx, a.engineeringState, a.binding, a.member.UserID)
	if err != nil {
		return err
	}
	if req.Epoch != nil && *req.Epoch != a.binding.BindingEpoch {
		return baselineError(403, "wiki_agent_epoch_stale")
	}
	if req.Page == "" {
		pages, err := a.q.LabrastroListBaselinePages(ctx, db.LabrastroListBaselinePagesParams{WorkspaceID: a.project.WorkspaceID, ProjectID: a.project.ID})
		if err != nil {
			return err
		}
		var directory strings.Builder
		for _, page := range pages {
			if !page.ArchivedAt.Valid {
				fmt.Fprintf(&directory, "%s@v%d %s\n", page.Slug, page.LastRevisionNumber, page.Title)
			}
		}
		turn := followup.WikiTurn{Question: req.Question, Sources: []string{"project:" + a.project.ID.String()}, ProjectConversation: true}
		return h.submitWikiTurn(w, r, a, turn, "Project directory (use baseline map/get to verify):\n"+engineeringContextText(directory.String(), 8000))
	}
	var projection *followup.IntentProposal
	if p := req.Intent; p != nil {
		if p.Epoch != a.binding.BindingEpoch {
			return baselineError(403, "wiki_agent_epoch_stale")
		}
		if req.To < 1 || req.Section == "" || req.From != 0 || strings.TrimSpace(p.Content) == "" || strings.TrimSpace(p.Reason) == "" || !wikiChangeSummaryValid(&p.Reason) {
			return baselineError(422, "invalid_wiki_change")
		}
		target, ok := a.changeTarget(ctx, w, req.Page, req.To)
		if !ok {
			return nil
		}
		page := target.pages[target.index]
		if _, err = clauses.ChangeBody(page.ID.String(), target.current.ContentMarkdown, req.Section, p.Content); err != nil {
			return err
		}
		projection = &followup.IntentProposal{Epoch: p.Epoch, Page: page.Slug, Section: req.Section, Base: req.To, Content: p.Content, Reason: p.Reason}
	}
	preview := h.buildImpactPreview(w, r, a.engineeringState, hidden, req.impactRequest)
	if preview == nil {
		return nil
	}
	rev := preview.To
	if req.Draft != nil {
		rev = req.Base
	}
	anchor := req.Section
	if anchor == "" {
		anchor = req.Clause
	}
	ref := preview.Page
	if anchor != "" {
		ref += "#" + anchor
	}
	sources := []string{fmt.Sprintf("%s@v%d", ref, rev)}
	if req.Component != "" {
		sources = append(sources, req.Component)
	}
	if req.Source != "" {
		sources = append(sources, req.Source, req.Target)
	}
	if preview.From > 0 && preview.From != rev {
		sources = append(sources, fmt.Sprintf("%s@v%d", preview.Page, preview.From))
	}
	for _, item := range preview.Implementations {
		sources = append(sources, item.FQN)
	}
	// Never persist another project's issue details in this conversation.
	// Re-check current ownership because historical bindings can outlive moves.
	issues := slices.Concat(preview.InFlight, preview.Historical)
	if len(issues) > 0 {
		ids := make([]pgtype.UUID, len(issues))
		for i, item := range issues {
			ids[i] = parseUUID(item.ID)
		}
		projects, err := a.q.ListIssueProjectIDs(ctx, ids)
		if err != nil {
			return err
		}
		local := make(map[string]bool, len(projects))
		for _, item := range projects {
			local[item.ID.String()] = item.ProjectID == a.project.ID
		}
		external := func(item traceability.ImpactIssue) bool { return !local[item.ID] }
		preview.InFlight = slices.DeleteFunc(preview.InFlight, external)
		preview.Historical = slices.DeleteFunc(preview.Historical, external)
		for _, item := range issues {
			if external(item) {
				continue
			}
			sources = append(sources, "Issue "+item.ID)
			for _, link := range item.Links {
				for _, patch := range link.Patches {
					sources = append(sources, "PR "+patch.ID)
				}
			}
		}
	}
	data, err := json.Marshal(preview)
	if err != nil {
		return err
	}
	details := engineeringContextText(string(data), 8000)
	if req.Draft != nil {
		details += "\nUnpublished draft:\n" + engineeringContextText(*req.Draft, 8000)
	}
	if req.Section != "" && req.Draft == nil {
		pages, i, ok := a.wikiResolvePage(ctx, w, req.Page)
		if !ok {
			return nil
		}
		revision, err := a.wikiRevisionByNumber(ctx, pages[i].ID, rev)
		if err != nil {
			return err
		}
		content, err := engineering.SectionSubtree(revision.ContentMarkdown, req.Section)
		if err != nil {
			return err
		}
		details += "\n" + engineeringContextText(content, 8000)
	}
	return h.submitWikiTurn(w, r, a, followup.WikiTurn{Proposal: projection, Question: req.Question, Sources: uniqueStrings(sources)}, details)
}

func (h *Handler) submitWikiTurn(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest, t followup.WikiTurn, details string) error {
	ctx := r.Context()
	// A correction can overtake a queued, interrupted or unanswered request.
	previous, err := a.turns(ctx, a.actor.id, pgtype.UUID{}, pgtype.UUID{}, 10)
	if err != nil {
		return err
	}
	for _, row := range slices.Backward(previous) {
		var last followup.WikiTurn
		if err = json.Unmarshal(row.Context, &last); err != nil {
			return err
		}
		if last.Check {
			continue
		}
		details += "\nEarlier member input " + row.ChatInputTaskID.String() + ": " + engineeringContextText(last.Question, 1200)
		if row.Status == "completed" && row.Answer != "" {
			details += "\nAssistant: " + engineeringContextText(row.Answer, 1200)
		}
	}
	p, err := a.permissions(ctx)
	if err != nil {
		return err
	}
	t.PermissionRevision = p.Revision
	task, err := h.enqueueWikiTurn(ctx, a.engineeringState, a.binding, a.member.UserID, t, details)
	if err != nil {
		return err
	}
	if err = a.tx.Commit(ctx); err != nil {
		return err
	}
	h.TaskService.FinalizeAutomatedChatTurnEnqueue(ctx, task)
	writeJSON(w, 202, map[string]any{"task_id": task.ID, "chat_session_id": task.ChatSessionID, "sources": t.Sources, "binding_epoch": a.binding.BindingEpoch})
	return nil
}

func (h *Handler) listWikiProposals(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest) error {
	rows, err := a.q.ListWikiProposals(r.Context(), db.ListWikiProposalsParams{WorkspaceID: a.project.WorkspaceID, ProjectID: a.project.ID})
	if err != nil {
		return err
	}
	writeJSON(w, 200, rows)
	return nil
}

type wikiChange struct {
	Kind    string      `json:"edit_kind"`
	Page    string      `json:"page_slug"`
	Section string      `json:"section"`
	Base    int32       `json:"base_revision_number"`
	Content string      `json:"content_markdown"`
	Reason  string      `json:"reason"`
	Issue   pgtype.UUID `json:"issue_id"`
	PR      pgtype.UUID `json:"pull_request_id"`
}

func (a *wikiAgentRequest) changeTarget(ctx context.Context, w http.ResponseWriter, ref string, base int32) (*wikiTarget, bool) {
	target, ok := a.wikiWriteTarget(ctx, w, ref, base, true)
	if ok && target.current.RevisionNumber != base {
		a.writeWikiConflict(w, target.current)
		return nil, false
	}
	return target, ok
}

func (h *Handler) proposeWikiChange(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest) error {
	ctx, c := r.Context(), a.binding
	if a.actor.kind != "agent" {
		return baselineError(403, "wiki_agent_required")
	}
	_, turn, err := h.wikiTask(ctx, a, true)
	if err != nil {
		return err
	}
	var req wikiChange
	if !decodeEngineering(w, r, &req) {
		return nil
	}
	if p := turn.Proposal; p != nil && (p.Epoch != turn.Epoch || req.Kind != "contract_change" || req.Page != p.Page || req.Section != p.Section || req.Base != p.Base || req.Content != p.Content || req.Reason != p.Reason || req.Issue.Valid || req.PR.Valid) {
		return baselineError(422, "invalid_wiki_change")
	}
	// Page-based sharing remains pinned to the member's exact projection.
	if turn.Proposal == nil && !turn.ProjectConversation && intentmodel.HasEvents(req.Content) {
		return baselineError(403, "intent_proposal_required")
	}
	if req.Base < 1 || req.Section == "" {
		return baselineError(422, "invalid_wiki_change")
	}
	target, ok := a.changeTarget(ctx, w, req.Page, req.Base)
	if !ok {
		return nil
	}
	page := target.pages[target.index]
	if req.Kind == "fact_sync" {
		return h.syncWikiFact(w, r, a, page, target.current, req)
	}
	if req.Kind != "contract_change" || strings.TrimSpace(req.Reason) == "" || !wikiChangeSummaryValid(&req.Reason) || strings.TrimSpace(req.Content) == "" {
		return baselineError(422, "invalid_wiki_change")
	}
	if _, err = clauses.ChangeBody(page.ID.String(), target.current.ContentMarkdown, req.Section, req.Content); err != nil {
		return err
	}
	proposal, err := a.q.CreateWikiProposal(ctx, db.CreateWikiProposalParams{WorkspaceID: c.WorkspaceID, ProjectID: c.ProjectID, PageID: page.ID, BaseRevisionNumber: req.Base, Section: req.Section, ContentMarkdown: req.Content, Reason: req.Reason, AgentID: a.actor.id, TaskID: a.actor.task})
	if errors.Is(err, pgx.ErrNoRows) {
		return baselineError(409, "wiki_agent_proposal_exists")
	}
	if err != nil {
		return err
	}
	if err = a.tx.Commit(ctx); err != nil {
		return err
	}
	writeJSON(w, 201, proposal)
	return nil
}

// The request cannot supply prose, a URL, a patch state or a change hint.
// Resolve both sides of an existing project delivery from the provider mirror.
func (h *Handler) syncWikiFact(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest, page db.ProjectBaselinePage, base db.ProjectBaselineRevision, req wikiChange) error {
	ctx := r.Context()
	var scope []string
	if err := json.Unmarshal(a.binding.FactSyncScope, &scope); err != nil {
		return err
	}
	if !followup.InFactScope(scope, page.Slug, req.Section) || req.Content != "" || req.Reason != "" {
		return baselineError(403, "wiki_agent_fact_denied")
	}
	catalog, err := a.c4Catalog(ctx)
	if err != nil {
		return err
	}
	target := catalog.refs[page.Slug+"#"+req.Section]
	if !target.ID.Valid || target.Retired || target.Anchor != req.Section {
		return baselineError(422, "invalid_wiki_section")
	}
	if !req.Issue.Valid || !req.PR.Valid {
		return baselineError(422, "wiki_agent_delivery_required")
	}
	if err := a.wikiValidateSourceIssue(ctx, req.Issue); err != nil {
		return err
	}
	matches, err := a.q.WikiFactMatchesBinding(ctx, db.WikiFactMatchesBindingParams{WorkspaceID: page.WorkspaceID, IssueID: req.Issue, IssueProjectID: page.ProjectID, ClauseID: target.ID})
	if err != nil {
		return err
	}
	if !matches {
		return baselineError(422, "wiki_agent_delivery_required")
	}
	patches, err := a.q.ListReviewPatches(ctx, db.ListReviewPatchesParams{WorkspaceID: page.WorkspaceID, IssueIds: []pgtype.UUID{req.Issue}, ProjectIds: []pgtype.UUID{page.ProjectID}})
	if err != nil {
		return err
	}
	i := slices.IndexFunc(patches, func(p db.ListReviewPatchesRow) bool { return p.ID == req.PR && p.State == "merged" })
	if i < 0 {
		return baselineError(422, "wiki_agent_delivery_required")
	}
	content, err := clauses.DeliveryReceipt(base.ContentMarkdown, req.Section, req.Issue.String(), req.PR.String(), patches[i].PrNumber)
	if err != nil {
		return err
	}
	if content == base.ContentMarkdown {
		writeJSON(w, 200, wikiRevisionJSON(base))
		return nil
	}
	a.clauseWrite = clauseWriteOptions{receiptClause: target.ID}
	rev, err := a.wikiInsertRevision(ctx, &page, "content", content, "Merged PR "+req.PR.String(), base.ID, pgtype.UUID{}, req.Issue, a.actor)
	if err != nil {
		return err
	}
	return h.commitWikiChange(w, r, a, page, rev, wikiRevisionJSON(rev))
}

func (h *Handler) commitWikiChange(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest, page db.ProjectBaselinePage, rev db.ProjectBaselineRevision, result any) error {
	if err := a.tx.Commit(r.Context()); err != nil {
		return err
	}
	if rev.ID.Valid {
		h.wikiChanged(a.engineeringState, a.actor, page, "content", rev.RevisionNumber)
		h.compileWikiSummary(page, rev)
	}
	writeJSON(w, 200, result)
	return nil
}

func (h *Handler) decideWikiChange(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest) error {
	ctx := r.Context()
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "proposalId"), "proposalId")
	if !ok {
		return nil
	}
	var req struct {
		Decision string `json:"decision"`
		Base     int32  `json:"base_revision_number"`
		decisionSource
		clauseApproval
	}
	if !decodeEngineering(w, r, &req) {
		return nil
	}
	if req.Decision != "rejected" && req.Decision != "effective" && req.Decision != "approved_pending" {
		return baselineError(422, "invalid_decision")
	}
	signer, err := h.signWikiDecision(ctx, a, req.decisionSource)
	if err != nil {
		return err
	}
	receipt := db.DecideWikiProposalParams{
		ID: id, WorkspaceID: a.project.WorkspaceID, ProjectID: a.project.ID,
		DecidedBy: signer.id, DecidedByType: pgtype.Text{String: signer.kind, Valid: true}, DecisionTaskID: signer.task,
		DecisionInputID: signer.input, DecisionMemberID: signer.member, DecisionReason: signer.reason,
	}
	p, err := a.q.LockWikiProposal(ctx, db.LockWikiProposalParams{WorkspaceID: a.project.WorkspaceID, ProjectID: a.project.ID, ID: id})
	if err != nil {
		return err
	}
	if signer.task.Valid && req.Base != p.BaseRevisionNumber {
		return baselineError(409, "baseline_conflict")
	}
	status := "rejected"
	var page db.ProjectBaselinePage
	var rev db.ProjectBaselineRevision
	if req.Decision != "rejected" {
		target, ok := a.changeTarget(ctx, w, p.PageID.String(), p.BaseRevisionNumber)
		if !ok {
			return nil
		}
		page = target.pages[target.index]
		content, err := clauses.ChangeBody(page.ID.String(), target.current.ContentMarkdown, p.Section, p.ContentMarkdown)
		if err != nil {
			return err
		}
		if err = a.seedClauses(ctx); err != nil {
			return err
		}
		catalog, err := a.c4Catalog(ctx)
		if err != nil {
			return err
		}
		clause := catalog.refs[page.Slug+"#"+p.Section]
		if !clause.ID.Valid || clause.Retired {
			return baselineError(409, "clause_not_found")
		}
		a.clauseWrite = clauseWriteOptions{Edit: "contract_change", DraftKeys: []string{clause.Key}}
		rev, err = a.wikiInsertRevision(ctx, &page, "content", content, p.Reason, target.current.ID, pgtype.UUID{}, pgtype.UUID{}, a.actor)
		if err != nil {
			return err
		}
		err = a.tx.QueryRow(ctx, "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND revision_id=$2", clause.ID, rev.ID).Scan(&req.Version)
		if errors.Is(err, pgx.ErrNoRows) {
			return baselineError(409, "wiki_agent_no_change")
		}
		if err != nil {
			return err
		}
		if req.Decision == "effective" || req.Rule == "" {
			req.Rule = "manual_decider"
		}
		if req.Scope.Kind == "" {
			req.Scope.Kind = "new_issues"
		}
		if err = a.transitionClause(r, clause.ID.String(), req.clauseApproval, signer, false); err != nil {
			return err
		}
		if req.Decision == "effective" {
			if err = a.transitionClause(r, clause.ID.String(), req.clauseApproval, signer, true); err != nil {
				return err
			}
		}
		status = "approved"
	}
	receipt.Status, receipt.RevisionID = status, rev.ID
	result, err := a.q.DecideWikiProposal(ctx, receipt)
	if err != nil {
		return err
	}
	var approvals []approvalReceipt
	if req.Decision == "approved_pending" {
		approvals, err = a.pendingApprovals(r, a.tx, []pgtype.UUID{req.Version})
		if err != nil {
			return err
		}
	}
	return h.commitWikiChange(w, r, a, page, rev, struct {
		db.ProjectWikiChangeProposal
		Approvals []approvalReceipt `json:"approvals,omitempty"`
	}{result, approvals})
}
