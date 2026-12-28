package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/engineering/followup"
	replay "github.com/multica-ai/multica/server/internal/engineering/intentreplay"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/yuin/goldmark/ast"
)

func (h *Handler) RegisterLabrastroIntentCheckRoutes(r chi.Router) {
	const base = "/api/projects/{id}/baseline/intent-checks"
	r.Post("/api/projects/{id}/wiki-agent/intent-checks", h.wikiAgent(h.requestIntent))
	r.Get(base, h.wikiAgent(h.readIntent))
	r.Get(base+"/{checkId}", h.wikiAgent(h.readIntent))
	r.Post(base+"/{checkId}/confirm", h.wikiAgent(h.confirmIntent))
}

type intentOrigin struct {
	Project   pgtype.UUID `json:"project_id"`
	Page      pgtype.UUID `json:"page_id"`
	Slug      string      `json:"page_slug"`
	Section   string      `json:"section"`
	Revision  pgtype.UUID `json:"revision_id"`
	Number    int32       `json:"revision_number"`
	Clause    pgtype.UUID `json:"clause_id"`
	Version   pgtype.UUID `json:"clause_version_id"`
	Semantic  pgtype.UUID `json:"semantic_version_id"`
	Proposal  string      `json:"proposal_id,omitempty"`
	Candidate string      `json:"candidate_sha256,omitempty"`
	Base      int32       `json:"base_revision_number,omitempty"`
}
type intentContract struct {
	Origin      intentOrigin     `json:"origin"`
	Policy      *string          `json:"policy"`
	Policies    []string         `json:"policies"`
	Spec        string           `json:"spec_sha256"`
	Events      string           `json:"event_sha256"`
	Snapshot    string           `json:"contract_snapshot_sha256,omitempty"`
	Obligations []clauses.Clause `json:"obligations"`
}
type intentPatchRef struct {
	Issue  pgtype.UUID `json:"issue_id"`
	PR     pgtype.UUID `json:"pull_request_id"`
	Commit string      `json:"commit_sha"`
}
type intentRequest struct {
	Schema    string           `json:"schema"`
	ID        string           `json:"request_id"`
	Page      string           `json:"page_slug"`
	Section   string           `json:"section"`
	Number    int32            `json:"revision_number"`
	Proposal  pgtype.UUID      `json:"proposal_id"`
	Candidate *string          `json:"candidate_markdown"`
	Lanes     []string         `json:"lanes"`
	Patch     *intentPatchRef  `json:"patch_ref"`
	Requested replay.Resources `json:"requested"`
}

func decodeIntent(w http.ResponseWriter, r *http.Request, v any) error {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20))
	d.DisallowUnknownFields()
	if d.Decode(v) != nil || d.Decode(new(any)) != io.EOF {
		return baselineError(422, "invalid_intent_request")
	}
	return nil
}
func intentJSON(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}
func intentPatch(pr db.ListBoundaryPRsRow) replay.Patch {
	return replay.Patch{Issue: pr.IssueID.String(), PR: pr.ID.String(), Kind: pr.Kind, Head: pr.HeadSha, Base: pr.BaseSha, Commit: pr.HeadSha, Repository: pr.RepoOwner + "/" + pr.RepoName}
}

func resolveIntentPatch(ctx context.Context, q *db.Queries, p db.Project, ref intentPatchRef) (replay.Patch, error) {
	var none replay.Patch
	issue, err := q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{WorkspaceID: p.WorkspaceID, ID: ref.Issue})
	if err != nil {
		return none, err
	}
	if issue.ProjectID != p.ID {
		return none, pgx.ErrNoRows
	}
	if ref.PR.Valid {
		rows, err := q.ListBoundaryPRs(ctx, db.ListBoundaryPRsParams{WorkspaceID: p.WorkspaceID, IssueID: issue.ID, Pr: ref.PR})
		if err != nil {
			return none, err
		}
		if len(rows) != 1 || !validComparisonSHA(rows[0].HeadSha) || ref.Commit != "" && ref.Commit != rows[0].HeadSha {
			return none, baselineError(409, "stale_patch")
		}
		return intentPatch(rows[0]), nil
	}
	if !validComparisonSHA(ref.Commit) {
		return none, baselineError(422, "invalid_patch_ref")
	}
	resources, err := q.ListProjectResourcesInWorkspace(ctx, db.ListProjectResourcesInWorkspaceParams{WorkspaceID: p.WorkspaceID, ProjectID: p.ID})
	if err != nil {
		return none, err
	}
	var repository string
	for _, resource := range resources {
		if resource.ResourceType != "github_repo" {
			continue
		}
		var repo githubRepoRef
		if err = json.Unmarshal(resource.ResourceRef, &repo); err != nil {
			return none, err
		}
		owner, name, ok := parseGitHubOwnerRepo(repo.URL)
		if !ok || repository != "" {
			return none, baselineError(422, "ambiguous_patch_ref")
		}
		repository = owner + "/" + name
	}
	if repository == "" {
		return none, baselineError(422, "invalid_patch_ref")
	}
	return replay.Patch{Repository: repository, Commit: ref.Commit, Issue: issue.ID.String()}, nil
}

func (h *Handler) requestIntent(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest) error {
	ctx, c := r.Context(), a.binding
	if a.actor.kind != "agent" {
		return baselineError(403, "wiki_agent_required")
	}
	task, err := a.q.GetAgentTask(ctx, a.actor.task)
	if err != nil {
		return err
	}
	var turn followup.WikiTurn
	if !task.OriginatorUserID.Valid || !task.ChatInputTaskID.Valid || task.AgentID != a.actor.id || task.AgentID != c.WikiAgentID || task.ChatSessionID != c.ChatSessionID || json.Unmarshal(task.Context, &turn) != nil || !turn.Isolated || turn.Epoch != c.BindingEpoch || turn.Project != c.ProjectID.String() {
		return baselineError(403, "wiki_agent_epoch_stale")
	}
	if _, err = h.wikiRequester(ctx, a.engineeringState, c, task.OriginatorUserID); err != nil {
		return err
	}
	var req intentRequest
	if err = decodeIntent(w, r, &req); err != nil {
		return err
	}
	impl := slices.Contains(req.Lanes, "implementation")
	if req.Schema != "intent.v1" || strings.TrimSpace(req.ID) == "" || len(req.ID) > 128 || req.Page == "" || req.Section == "" || req.Number < 1 || req.Proposal.Valid && req.Candidate != nil || !replay.ValidLanes(req.Lanes) || impl != (req.Patch != nil) || !req.Requested.Valid() || req.Requested.Wall == 0 || req.Requested.CPU == 0 || req.Requested.Memory == 0 || impl && req.Requested.DB < 1 {
		return baselineError(422, "invalid_intent_request")
	}
	target, ok := a.changeTarget(ctx, w, req.Page, req.Number)
	if !ok {
		return nil
	}
	page := target.pages[target.index]
	rev := target.current
	catalog, err := a.c4Catalog(ctx)
	if err != nil {
		return err
	}
	clause := catalog.refs[page.Slug+"#"+req.Section]
	if !clause.ID.Valid || clause.Retired {
		return pgx.ErrNoRows
	}
	origin := intentOrigin{Project: c.ProjectID, Page: page.ID, Slug: page.Slug, Section: req.Section, Revision: rev.ID, Number: req.Number, Clause: clause.ID}
	var body string
	for _, s := range clauses.Sections(page.ID.String(), rev.ContentMarkdown) {
		if s.Key != clause.Key {
			continue
		}
		err = a.tx.QueryRow(ctx, `SELECT id,semantic_version_id FROM project_baseline_clause_version WHERE workspace_id=$1 AND project_id=$2 AND clause_id=$3 AND content_sha256=$4 ORDER BY created_at DESC LIMIT 1`, c.WorkspaceID, c.ProjectID, clause.ID, s.Hash).Scan(&origin.Version, &origin.Semantic)
		if err != nil {
			return err
		}
		body = s.Body
		break
	}
	if !origin.Version.Valid {
		return pgx.ErrNoRows
	}
	if req.Proposal.Valid {
		proposal, err := a.q.GetIntentProposal(ctx, db.GetIntentProposalParams{WorkspaceID: c.WorkspaceID, ProjectID: c.ProjectID, PageID: page.ID, ID: req.Proposal})
		if err != nil {
			return err
		}
		if proposal.Section != req.Section || proposal.BaseRevisionNumber != req.Number {
			return baselineError(409, "baseline_conflict")
		}
		req.Candidate = &proposal.ContentMarkdown
		origin.Proposal = proposal.ID.String()
	}
	if req.Candidate != nil {
		body = *req.Candidate
		if _, err = clauses.ChangeBody(page.ID.String(), rev.ContentMarkdown, req.Section, body); err != nil {
			return err
		}
		origin.Base = req.Number
		origin.Candidate = replay.Digest([]byte(body))
	}
	in, declared := freezeIntent(body)
	if declared && in.Invalid {
		return baselineError(422, "invalid_intent_request")
	}
	if !declared {
		in.Invalid = true
		in.Events = replay.Digest([]byte(body))
	}
	in.Lanes = req.Lanes
	params := db.CreateIntentCheckParams{WorkspaceID: c.WorkspaceID, ProjectID: c.ProjectID, Scene: "investigation", Audience: "turn", ClauseID: origin.Clause, TaskID: task.ChatInputTaskID, ChatSessionID: c.ChatSessionID, BindingEpoch: pgtype.Int8{Int64: c.BindingEpoch, Valid: true}, OriginatorUserID: task.OriginatorUserID}
	params.RequestKey = replay.Hash([]any{c.ChatSessionID, c.BindingEpoch, params.TaskID, req.ID})
	if impl {
		patch, err := resolveIntentPatch(ctx, a.q, a.project, *req.Patch)
		if err != nil {
			return err
		}
		params.IssueID = req.Patch.Issue
		params.Patch = intentJSON(patch)
	}
	check, created, err := h.saveIntent(ctx, a.q, params, in, intentContract{Origin: origin, Obligations: []clauses.Clause{}}, req.Requested)
	if err != nil {
		return err
	}
	if err = a.tx.Commit(ctx); err != nil {
		return err
	}
	if created {
		h.startIntent(check)
	}
	writeJSON(w, 202, intentReceipt(check, false, true))
	return nil
}

func reserveIntent(ctx context.Context, q *db.Queries, p db.IntentBudgetUsageParams, b *replay.Budget, taskID pgtype.UUID, reuse bool) (string, error) {
	var session, task replay.Resources
	rows, err := q.IntentBudgetUsage(ctx, p)
	if err != nil {
		return "", err
	}
	for _, row := range rows {
		var prev replay.Budget
		if err = json.Unmarshal(row.Budget, &prev); err != nil {
			return "", err
		}
		session = session.Add(prev.Charge())
		if row.TaskID == taskID {
			task = task.Add(prev.Charge())
		}
	}
	return b.Reserve(session, task, reuse), nil
}

func (h *Handler) intentRecovered(last db.ProjectIntentResult) (bool, error) {
	var info struct {
		ModelUnavailable bool   `json:"model_unavailable"`
		FailedTool       string `json:"failed_tool_sha256"`
		Environment      string `json:"environment_sha256"`
	}
	if err := json.Unmarshal(last.Tools, &info); err != nil {
		return false, err
	}
	if info.Environment != "" && info.Environment != replay.Environment() {
		return true, nil
	}
	_, available := any(h).(replay.Evaluator)
	if !available || info.ModelUnavailable {
		return available, nil
	}
	var evidence struct {
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(last.Evaluations, &evidence); err != nil {
		return false, err
	}
	current := replay.FailedTool(evidence.Reason)
	return current != "" && current != info.FailedTool, nil
}

// Called with the engineering project locked, serializing reservations and
// idempotency checks with binding changes and confirmation decisions.
func (h *Handler) saveIntent(ctx context.Context, q *db.Queries, p db.CreateIntentCheckParams, in replay.Input, c intentContract, requested replay.Resources) (db.ProjectIntentCheck, bool, error) {
	c.Policy, c.Policies, c.Spec, c.Events = in.Policy, in.Policies, in.Spec, in.Events
	p.Contract = intentJSON(c)
	p.Input = intentJSON(in)
	identity := []any{p.Scene, p.Audience, p.TaskID, p.OriginatorUserID, p.BindingEpoch, c.Snapshot, c.Origin.Clause, c.Origin.Semantic, c.Origin.Candidate, c.Origin.Proposal, c.Spec, c.Events, in.Lanes, c.Policy, p.Patch, requested}
	if c.Origin.Base != 0 {
		identity = append(identity, c.Origin.Base)
	}
	p.InputSha256 = replay.Hash(identity)
	if p.RequestKey == "" {
		p.RequestKey = p.InputSha256
	}
	b := replay.Budget{Scope: p.Audience, Requested: requested}
	reuse := false
	old, err := q.FindIntentCheck(ctx, db.FindIntentCheckParams{WorkspaceID: p.WorkspaceID, ProjectID: p.ProjectID, RequestKey: p.RequestKey})
	if err == nil {
		if old.InputSha256 != p.InputSha256 {
			return old, false, baselineError(409, "intent_request_conflict")
		}
		if old.Phase != "finished" {
			return old, false, nil
		}
		// A newly installed evaluator or collection environment may recover a
		// missing-tool report. An ordinary retry still returns the old receipt.
		results, err := q.IntentResults(ctx, db.IntentResultsParams{WorkspaceID: p.WorkspaceID, ProjectID: p.ProjectID, CheckID: old.ID})
		if err != nil || len(results) == 0 {
			return old, false, err
		}
		last := results[len(results)-1]
		recovered, err := h.intentRecovered(last)
		if err != nil || !recovered {
			return old, false, err
		}
		if p.Audience == "project" && last.CollectionSha256.Valid {
			var patch replay.Patch
			if err = json.Unmarshal(p.Patch, &patch); err != nil {
				return old, false, err
			}
			reuse = last.CollectionSha256.String == replay.Collection(patch, in.Scenario)
		}
		if err = json.Unmarshal(old.Budget, &b); err != nil {
			return old, false, err
		}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return old, false, err
	}
	p.Phase, err = reserveIntent(ctx, q, db.IntentBudgetUsageParams{WorkspaceID: p.WorkspaceID, ProjectID: p.ProjectID, ChatSessionID: p.ChatSessionID, BindingEpoch: p.BindingEpoch, IssueID: p.IssueID, Patch: p.Patch, Snapshot: c.Snapshot}, &b, p.TaskID, reuse)
	if err != nil {
		return old, false, err
	}
	if old.ID.Valid {
		if p.Phase == "pending_confirmation" {
			b.Decision = nil
		}
		row, err := intentPhase(ctx, q, old, p.Phase, b)
		return row, true, err
	}
	p.Budget = intentJSON(b)
	row, err := q.CreateIntentCheck(ctx, p)
	return row, true, err
}

// Resolve ordinary obligations against the live effective head without
// rewriting historical bindings. A changes binding pins its approved target.
func intentTargets(ctx context.Context, q *db.Queries, ws, project, issue pgtype.UUID, includeTerminal bool) ([]clauses.Clause, error) {
	rows, err := q.ListIssueContractTargets(ctx, db.ListIssueContractTargetsParams{WorkspaceID: ws, IssueProjectID: project, IssueID: issue, IncludeTerminal: includeTerminal})
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	if includeTerminal {
		ticket, err := q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{WorkspaceID: ws, ID: issue})
		if err != nil {
			return nil, err
		}
		terminal, err := issueBaselineBindingTerminal(ctx, q, ws, ticket.Status)
		if err != nil {
			return nil, err
		}
		// Closed issues keep the pinned targets, including superseded versions.
		if terminal {
			return assembleIntentTargets(ctx, q, ws, issue, rows)
		}
	}
	active := rows[:0]
	for _, row := range rows {
		head, err := q.GetIssueBaselineBindingClause(ctx, db.GetIssueBaselineBindingClauseParams{WorkspaceID: ws, IssueProjectID: project, ProjectID: row.TargetProjectID, ID: row.ClauseID, IssueID: issue, RelationKind: row.RelationKind})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if row.RelationKind != "changes" && row.VersionState != "approved_pending" && row.TargetVersionID != head.EffectiveVersionID {
			if !head.EffectiveVersionID.Valid {
				continue
			}
			v, err := q.IntentClauseVersion(ctx, db.IntentClauseVersionParams{WorkspaceID: ws, ProjectID: row.TargetProjectID, ID: head.EffectiveVersionID})
			if err != nil {
				return nil, err
			}
			row.TargetVersionID, row.RevisionID, row.SemanticVersionID, row.ContentSha256, row.VersionState = v.ID, v.RevisionID, v.SemanticVersionID, v.ContentSha256, v.VersionState
		}
		if row.VersionState == "effective" || row.VersionState == "approved_pending" {
			active = append(active, row)
		}
	}
	return assembleIntentTargets(ctx, q, ws, issue, active)
}

func assembleIntentTargets(ctx context.Context, q *db.Queries, ws, issue pgtype.UUID, rows []db.ListIssueContractTargetsRow) ([]clauses.Clause, error) {
	assembly, _, err := directIssueContract(ctx, q, ws, issue, rows, projectaccess.Hidden{})
	if err != nil {
		return nil, err
	}
	return append(assembly.AssembledClauses, assembly.OmittedClauses...), nil
}

func (h *Handler) intentIssueChanged(ctx context.Context, issue db.Issue) {
	h.intentDelivery(ctx, db.ListBoundaryPRsParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID})
}
func (h *Handler) intentProjectChanged(ctx context.Context, ws, project pgtype.UUID) {
	ctx = context.WithoutCancel(ctx)
	issues, err := h.Queries.IntentBoundIssues(ctx, db.IntentBoundIssuesParams{WorkspaceID: ws, TargetProjectID: project})
	if err != nil {
		slog.WarnContext(ctx, "load affected intent bindings", "err", err)
		return
	}
	for _, id := range issues {
		h.intentDelivery(ctx, db.ListBoundaryPRsParams{WorkspaceID: ws, IssueID: id})
	}
}
func (h *Handler) intentDelivery(ctx context.Context, scope db.ListBoundaryPRsParams) {
	ctx = context.WithoutCancel(ctx)
	prs, err := h.Queries.ListBoundaryPRs(ctx, scope)
	if err != nil {
		slog.WarnContext(ctx, "load intent patches", "err", err)
		return
	}
	for _, pr := range prs {
		if err = h.scheduleIntent(ctx, scope.WorkspaceID, pr); err != nil {
			slog.WarnContext(ctx, "schedule intent check", "issue_id", pr.IssueID, "err", err)
		}
	}
}

func (h *Handler) intentLock(ctx context.Context, ws, project pgtype.UUID) (*engineeringState, error) {
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return nil, err
	}
	s := &engineeringState{tx: tx, q: h.Queries.WithTx(tx)}
	if _, err = s.q.LockWorkspaceForChatSessionCreate(ctx, ws); err == nil {
		s.project, err = s.q.LabrastroLockEngineeringProject(ctx, db.LabrastroLockEngineeringProjectParams{WorkspaceID: ws, ID: project})
	}
	if err != nil {
		tx.Rollback(ctx)
		return nil, err
	}
	return s, nil
}

func (h *Handler) scheduleIntent(ctx context.Context, ws pgtype.UUID, pr db.ListBoundaryPRsRow) error {
	s, err := h.intentLock(ctx, ws, pr.ProjectID)
	if err != nil {
		return err
	}
	defer s.tx.Rollback(ctx)
	items, err := intentTargets(ctx, s.q, ws, pr.ProjectID, pr.IssueID, false)
	if err != nil || len(items) == 0 {
		return err
	}
	snapshot := clauses.SnapshotDigest(items)
	var queued []db.ProjectIntentCheck
	for _, item := range items {
		in, declared := freezeIntent(item.Body)
		if !declared {
			continue
		}
		project, version := parseUUID(item.TargetProjectID), parseUUID(item.TargetClauseVersionID)
		v, err := s.q.IntentClauseVersion(ctx, db.IntentClauseVersionParams{WorkspaceID: ws, ProjectID: project, ID: version})
		if err != nil {
			return err
		}
		origin := intentOrigin{Project: project, Page: v.PageID, Slug: v.Slug, Section: item.SectionAnchor, Revision: v.RevisionID, Number: v.RevisionNumber, Clause: v.ClauseID, Version: version, Semantic: v.SemanticVersionID}
		p := db.CreateIntentCheckParams{WorkspaceID: ws, ProjectID: pr.ProjectID, Scene: "delivery", Audience: "project", ClauseID: v.ClauseID, IssueID: pr.IssueID, Patch: intentJSON(intentPatch(pr))}
		resources := replay.Resources{Wall: 30000, CPU: 60000, Memory: 1024}
		if slices.Contains(in.Lanes, "implementation") {
			resources = replay.Resources{Wall: 120000, CPU: 240000, Memory: 4096, DB: 1}
		}
		row, created, err := h.saveIntent(ctx, s.q, p, in, intentContract{Origin: origin, Snapshot: snapshot, Obligations: items}, resources)
		if err != nil {
			return err
		}
		if created {
			queued = append(queued, row)
		}
	}
	if err = s.tx.Commit(ctx); err != nil {
		return err
	}
	for _, row := range queued {
		h.startIntent(row)
	}
	return nil
}

func (h *Handler) intentValidity(ctx context.Context, s *engineeringState, row db.ProjectIntentCheck) ([]string, error) {
	var contract intentContract
	if err := json.Unmarshal(row.Contract, &contract); err != nil {
		return nil, err
	}
	old := replay.Identity{Contract: contract.Snapshot, Epoch: row.BindingEpoch.Int64}
	if row.Patch != nil {
		if err := json.Unmarshal(row.Patch, &old.Patch); err != nil {
			return nil, err
		}
	}
	current := old
	if row.Audience == "turn" {
		c, err := s.q.GetWikiAgent(ctx, db.GetWikiAgentParams{WorkspaceID: row.WorkspaceID, ProjectID: row.ProjectID})
		if err != nil {
			return nil, err
		}
		current.Epoch = c.BindingEpoch
		if c.ChatSessionID != row.ChatSessionID || c.BindingEpoch != old.Epoch {
			return nil, baselineError(403, "wiki_agent_epoch_stale")
		}
		cfg, err := s.q.LabrastroGetEngineering(ctx, db.LabrastroGetEngineeringParams{WorkspaceID: row.WorkspaceID, ProjectID: row.ProjectID})
		if err != nil {
			return nil, err
		}
		if !cfg.Enabled {
			return nil, baselineError(403, "engineering_disabled")
		}
		if _, err = h.wikiRequester(ctx, s, c, row.OriginatorUserID); err != nil {
			return nil, err
		}
		o := contract.Origin
		live, err := s.q.IntentOriginCurrent(ctx, db.IntentOriginCurrentParams{
			WorkspaceID: row.WorkspaceID, ProjectID: row.ProjectID, ID: o.Clause,
			PageID: o.Page, SemanticVersionID: o.Semantic, BaseRevision: o.Base,
		})
		if err != nil {
			return nil, err
		}
		if !live {
			current.Contract = "changed"
		}
		if o.Proposal != "" {
			_, err = s.q.GetIntentProposal(ctx, db.GetIntentProposalParams{WorkspaceID: row.WorkspaceID, ProjectID: row.ProjectID, PageID: o.Page, ID: parseUUID(o.Proposal)})
			if errors.Is(err, pgx.ErrNoRows) {
				current.Contract = "changed"
			} else if err != nil {
				return nil, err
			}
		}
	} else {
		items, err := intentTargets(ctx, s.q, row.WorkspaceID, row.ProjectID, row.IssueID, true)
		if err != nil {
			return nil, err
		}
		current.Contract = clauses.SnapshotDigest(items)
	}
	if row.IssueID.Valid {
		if old.Patch.PR != "" {
			prs, err := s.q.ListBoundaryPRs(ctx, db.ListBoundaryPRsParams{WorkspaceID: row.WorkspaceID, IssueID: row.IssueID, Pr: parseUUID(old.Patch.PR)})
			if err != nil {
				return nil, err
			}
			current.Patch = replay.Patch{}
			for _, pr := range prs {
				if pr.ProjectID == row.ProjectID && pr.Kind == old.Patch.Kind {
					current.Patch = intentPatch(pr)
					break
				}
			}
		} else {
			patch, err := resolveIntentPatch(ctx, s.q, s.project, intentPatchRef{Issue: row.IssueID, Commit: old.Patch.Commit})
			if err != nil {
				return nil, err
			}
			current.Patch = patch
		}
	}
	return old.Validity(current), nil
}

func intentReceipt(row db.ProjectIntentCheck, decider, full bool) map[string]any {
	var budget replay.Budget
	_ = json.Unmarshal(row.Budget, &budget)
	canConfirm := decider && row.Phase == "pending_confirmation"
	receipt := map[string]any{"check_id": row.ID, "scene": row.Scene, "phase": row.Phase, "input_sha256": row.InputSha256, "can_confirm": canConfirm}
	if full || row.Audience == "project" {
		if row.Audience == "project" && !decider {
			budget.Decision = nil
		}
		receipt["budget"] = budget
	} else if decider {
		summary := map[string]any{"scope": budget.Scope, "requested": budget.Requested, "exceeded": budget.Exceeded}
		if budget.Decision != nil {
			summary["decision"] = budget.Decision
		}
		receipt["budget"] = summary
	}
	if row.Phase == "pending_confirmation" {
		receipt["reason"] = "budget_exceeded"
		receipt["recovery_action"] = "confirm"
	}
	return receipt
}

func intentVisible(row db.ProjectIntentCheck, hidden projectaccess.Hidden) bool {
	var c intentContract
	if json.Unmarshal(row.Contract, &c) != nil || !hidden.CanSeeProject(c.Origin.Project) {
		return false
	}
	for _, item := range c.Obligations {
		if !hidden.CanSeeProject(parseUUID(item.TargetProjectID)) {
			return false
		}
	}
	return true
}
func (h *Handler) readIntent(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest) error {
	ctx := r.Context()
	hidden, err := a.traceAccess(r)
	if err != nil {
		return err
	}
	p := db.ListIntentChecksParams{WorkspaceID: a.project.WorkspaceID, ProjectID: a.project.ID, Decider: a.decider()}
	if a.actor.kind == "member" {
		p.Viewer = a.actor.id
	} else {
		task, err := a.q.GetAgentTask(ctx, a.actor.task)
		if err != nil {
			return err
		}
		if task.ChatSessionID.Valid && task.ChatSessionID == a.binding.ChatSessionID && task.AgentID == a.binding.WikiAgentID {
			p.TurnID = task.ChatInputTaskID
		}
	}
	id := chi.URLParam(r, "checkId")
	var rows []db.ProjectIntentCheck
	if id != "" {
		check, ok := parseUUIDOrBadRequest(w, id, "checkId")
		if !ok {
			return nil
		}
		row, err := a.q.GetIntentCheck(ctx, db.GetIntentCheckParams{WorkspaceID: p.WorkspaceID, ProjectID: p.ProjectID, ID: check})
		if err != nil {
			return err
		}
		rows = []db.ProjectIntentCheck{row}
	} else {
		for name, dst := range map[string]*pgtype.UUID{"issue_id": &p.IssueID, "clause_id": &p.ClauseID, "task_id": &p.TaskID, "cursor": &p.AfterID} {
			if value := r.URL.Query().Get(name); value != "" {
				var ok bool
				*dst, ok = parseUUIDOrBadRequest(w, value, name)
				if !ok {
					return nil
				}
			}
		}
		rows, err = a.q.ListIntentChecks(ctx, p)
		if err != nil {
			return err
		}
	}
	out := map[string]any{}
	items := []any{}
	for i, row := range rows {
		if i == 50 {
			out["next_cursor"] = rows[i-1].ID
			break
		}
		full := row.Audience == "project" || p.Viewer.Valid && p.Viewer == row.OriginatorUserID || p.TurnID.Valid && p.TurnID == row.TaskID
		if !full && !(p.Decider && row.Phase == "pending_confirmation") || !intentVisible(row, hidden) {
			continue
		}
		validity, err := h.intentValidity(ctx, a.engineeringState, row)
		if err != nil {
			if id != "" {
				return err
			}
			continue
		}
		receipt := intentReceipt(row, p.Decider, full && row.Audience == "turn")
		if id == "" {
			items = append(items, receipt)
			continue
		}
		out["receipt"] = receipt
		if full {
			out["contract"] = json.RawMessage(row.Contract)
			if row.Patch != nil {
				out["patch"] = json.RawMessage(row.Patch)
			}
			results, err := a.q.IntentResults(ctx, db.IntentResultsParams{WorkspaceID: row.WorkspaceID, ProjectID: row.ProjectID, CheckID: row.ID})
			if err != nil {
				return err
			}
			records := []any{}
			for _, result := range results {
				records = append(records, map[string]any{"id": result.ID, "attempt": result.Attempt, "collection_sha256": result.CollectionSha256, "reused_result_id": result.ReusedResultID, "finished_at": result.FinishedAt, "tools": json.RawMessage(result.Tools), "evaluations": json.RawMessage(result.Evaluations), "observations": json.RawMessage(result.Observations), "findings": json.RawMessage(result.Findings)})
			}
			out["results"] = records
			out["validity"] = validity
			if len(validity) > 0 {
				out["recovery_action"] = "recompare"
			}
		}
	}
	if id == "" {
		out["items"] = items
	} else if out["receipt"] == nil {
		return pgx.ErrNoRows
	}
	writeJSON(w, 200, out)
	return nil
}

func intentPhase(ctx context.Context, q *db.Queries, row db.ProjectIntentCheck, next string, b replay.Budget) (db.ProjectIntentCheck, error) {
	return q.SetIntentPhase(ctx, db.SetIntentPhaseParams{WorkspaceID: row.WorkspaceID, ProjectID: row.ProjectID, ID: row.ID, Phase: next, Previous: row.Phase, Budget: intentJSON(b)})
}

func (h *Handler) confirmIntent(w http.ResponseWriter, r *http.Request, a *wikiAgentRequest) error {
	if !a.decider() {
		return baselineError(403, "engineering_not_decider")
	}
	ctx := r.Context()
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "checkId"), "checkId")
	if !ok {
		return nil
	}
	var req struct {
		Action string           `json:"action"`
		Digest string           `json:"input_sha256"`
		Grant  replay.Resources `json:"grant"`
	}
	if err := decodeIntent(w, r, &req); err != nil {
		return err
	}
	if req.Action != "approve" && req.Action != "deny" || !req.Grant.Valid() {
		return baselineError(422, "invalid_intent_decision")
	}
	row, err := a.q.GetIntentCheck(ctx, db.GetIntentCheckParams{WorkspaceID: a.project.WorkspaceID, ProjectID: a.project.ID, ID: id})
	if err != nil {
		return err
	}
	hidden, err := a.traceAccess(r)
	if err != nil {
		return err
	}
	if !intentVisible(row, hidden) {
		return pgx.ErrNoRows
	}
	var b replay.Budget
	if err = json.Unmarshal(row.Budget, &b); err != nil {
		return err
	}
	conflict := baselineError(409, "intent_confirmation_changed")
	if row.InputSha256 != req.Digest {
		return conflict
	}
	full := a.actor.id == row.OriginatorUserID
	if d := b.Decision; d != nil && d.Actor == a.actor.id.String() && d.Action == req.Action && d.Grant == req.Grant {
		writeJSON(w, 200, intentReceipt(row, true, full))
		return nil
	}
	if row.Phase != "pending_confirmation" {
		return conflict
	}
	validity, err := h.intentValidity(ctx, a.engineeringState, row)
	if err != nil {
		return err
	}
	if len(validity) > 0 {
		return conflict
	}
	b.Decision = &replay.Decision{Actor: a.actor.id.String(), Action: req.Action, Digest: req.Digest, Grant: req.Grant, At: time.Now().UTC()}
	next, status := "denied", 200
	if req.Action == "approve" {
		var contract intentContract
		if err = json.Unmarshal(row.Contract, &contract); err != nil {
			return err
		}
		next, err = reserveIntent(ctx, a.q, db.IntentBudgetUsageParams{WorkspaceID: row.WorkspaceID, ProjectID: row.ProjectID, ChatSessionID: row.ChatSessionID, BindingEpoch: row.BindingEpoch, IssueID: row.IssueID, Patch: row.Patch, Snapshot: contract.Snapshot}, &b, row.TaskID, false)
		if err != nil {
			return err
		}
		if next != "queued" {
			return baselineError(422, "insufficient_grant")
		}
		status = 202
	}
	row, err = intentPhase(ctx, a.q, row, next, b)
	if err != nil {
		return err
	}
	if err = a.tx.Commit(ctx); err != nil {
		return err
	}
	h.startIntent(row)
	writeJSON(w, status, intentReceipt(row, true, full))
	return nil
}

func (h *Handler) startIntent(row db.ProjectIntentCheck) {
	if row.Phase != "queued" {
		return
	}
	go func() {
		if err := h.runIntent(context.Background(), row); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			slog.Warn("intent execution unavailable", "check_id", row.ID, "err", err)
		}
	}()
}

// Only the winning queued -> running transition may dispatch work. No project
// lock or transaction is held during model execution or database replay.
func (h *Handler) runIntent(ctx context.Context, row db.ProjectIntentCheck) error {
	var b replay.Budget
	if err := json.Unmarshal(row.Budget, &b); err != nil {
		return err
	}
	s, err := h.intentLock(ctx, row.WorkspaceID, row.ProjectID)
	if err != nil {
		return err
	}
	defer s.tx.Rollback(ctx)
	validity, err := h.intentValidity(ctx, s, row)
	if err != nil || len(validity) != 0 {
		b.Reserved = replay.Resources{}
		if _, err = intentPhase(ctx, s.q, row, "cancelled", b); err != nil {
			return err
		}
		return s.tx.Commit(ctx)
	}
	row, err = intentPhase(ctx, s.q, row, "running", b)
	if err != nil {
		return err
	}
	if err = s.tx.Commit(ctx); err != nil {
		return err
	}
	start := time.Now()
	run, cancel := context.WithTimeout(ctx, time.Duration(b.Reserved.Wall)*time.Millisecond)
	evaluator, _ := any(h).(replay.Evaluator)
	result, used := h.executeIntent(run, row, b.Reserved, evaluator)
	used.Wall = time.Since(start).Milliseconds()
	if run.Err() != nil || len(used.Excess(b.Reserved)) > 0 {
		var input replay.Input
		_ = json.Unmarshal(row.Input, &input)
		result.Findings = intentJSON(replay.Unverified(input.Lanes, "resource_limit"))
		result.CollectionSha256 = pgtype.Text{}
	}
	cancel()
	peak := max(b.Used.Memory, used.Memory)
	b.Reserved, b.Used = replay.Resources{}, b.Used.Add(used)
	b.Used.Memory = peak
	s, err = h.intentLock(ctx, row.WorkspaceID, row.ProjectID)
	if err != nil {
		return err
	}
	defer s.tx.Rollback(ctx)
	validity, err = h.intentValidity(ctx, s, row)
	if err != nil || row.Audience == "turn" && len(validity) != 0 {
		if _, err = intentPhase(ctx, s.q, row, "cancelled", b); err != nil {
			return err
		}
	} else {
		if _, err = intentPhase(ctx, s.q, row, "finished", b); err != nil {
			return err
		}
		if err = s.q.AppendIntentResult(ctx, result); err != nil {
			return err
		}
	}
	return s.tx.Commit(ctx)
}

// Keep the same evidence shape for failed and successful attempts. Tool
// metadata belongs in the execution record, outside the model evidence.
type intentEvidence struct {
	Evaluations []replay.Evaluation `json:"evaluations"`
	Comparisons []json.RawMessage   `json:"comparisons"`
	Controls    json.RawMessage     `json:"controls"`
	Reason      string              `json:"reason,omitempty"`
	Recovery    string              `json:"recovery_action,omitempty"`
}

func (e intentEvidence) encode() []byte {
	if e.Evaluations == nil {
		e.Evaluations = []replay.Evaluation{}
	}
	if e.Comparisons == nil {
		e.Comparisons = []json.RawMessage{}
	}
	return intentJSON(e)
}

func (h *Handler) executeIntent(ctx context.Context, row db.ProjectIntentCheck, limit replay.Resources, evaluator replay.Evaluator) (db.AppendIntentResultParams, replay.Resources) {
	var in replay.Input
	var patch replay.Patch
	var used replay.Resources
	rec := db.AppendIntentResultParams{WorkspaceID: row.WorkspaceID, ProjectID: row.ProjectID, CheckID: row.ID, Tools: []byte("{}"), Evaluations: intentEvidence{}.encode(), Observations: []byte("[]")}
	if json.Unmarshal(row.Input, &in) != nil || in.Invalid || row.Patch != nil && json.Unmarshal(row.Patch, &patch) != nil || row.Scene == "delivery" && (!validComparisonSHA(patch.Head) || !validComparisonSHA(patch.Base) || in.Policy == nil) {
		rec.Findings = intentJSON(replay.Unverified(in.Lanes, "missing_frozen_input"))
		return rec, used
	}
	tools := map[string]any{"spec_sha256": in.Spec, "event_sha256": in.Events, "adapter_id": in.Scenario.Adapter, "quint": in.Scenario.Quint}
	var readings replay.Readings
	if slices.Contains(in.Lanes, "implementation") {
		start := time.Now()
		digest := replay.Collection(patch, in.Scenario)
		key := pgtype.Text{String: digest, Valid: digest != ""}
		if key.Valid && row.Audience == "project" {
			prev, err := h.Queries.ReusableIntentResult(ctx, db.ReusableIntentResultParams{WorkspaceID: row.WorkspaceID, ProjectID: row.ProjectID, IssueID: row.IssueID, ClauseID: row.ClauseID, CollectionSha256: key})
			var metadata struct {
				Versions map[string]replay.Versions `json:"versions"`
			}
			if err == nil && json.Unmarshal(prev.Tools, &metadata) == nil && json.Unmarshal(prev.Observations, &readings.Observations) == nil {
				readings.Versions = metadata.Versions
				if _, ok := readings.Values(in.Scenario.Traces); ok {
					rec.ReusedResultID = prev.ID
				}
			}
		}
		if !rec.ReusedResultID.Valid && key.Valid {
			capture, err := replay.Collect(ctx, row.WorkspaceID.String(), row.ProjectID.String(), patch, in.Scenario, limit)
			used = capture.Used
			if err != nil {
				tools["collection_error"] = "isolated_replay_unavailable"
				if used.DB > 0 {
					tools["collection_usage"] = "reserved_upper_bound"
				}
				readings = replay.Readings{}
			} else {
				readings = capture.Readings
				tools["stages"] = capture.Timings
			}
		}
		if _, ok := readings.Values(in.Scenario.Traces); ok {
			rec.CollectionSha256 = key
		}
		if len(readings.Observations) > 0 {
			rec.Observations = intentJSON(readings.Observations)
		}
		tools["versions"] = readings.Versions
		tools["environment_sha256"] = replay.Environment()
		tools["collection_ms"] = time.Since(start).Milliseconds()
	}
	if evaluator == nil {
		tools["model_unavailable"] = true
		rec.Tools = intentJSON(tools)
		rec.Findings = intentJSON(replay.Unverified(in.Lanes, "model_unavailable"))
		return rec, used
	}
	limit.CPU -= used.CPU
	if deadline, ok := ctx.Deadline(); ok {
		limit.Wall = time.Until(deadline).Milliseconds()
	}
	if limit.CPU <= 0 || limit.Wall <= 0 || used.Memory > limit.Memory {
		rec.Tools = intentJSON(tools)
		rec.Findings = intentJSON(replay.Unverified(in.Lanes, "resource_limit"))
		return rec, used
	}
	start := time.Now()
	raw, err := evaluator.EvaluateIntent(ctx, intentJSON(map[string]any{"schema": "intent.v1", "contract": json.RawMessage(row.Contract), "scenario": in.Scenario, "content_markdown": in.Markdown, "limits": limit}))
	var model struct {
		intentEvidence
		Tools json.RawMessage `json:"tools"`
	}
	if err != nil || json.Unmarshal(raw, &model) != nil {
		rec.Findings = intentJSON(replay.Unverified(in.Lanes, "evaluation_failed"))
	} else {
		rec.Evaluations = model.intentEvidence.encode()
		tools["model"] = model.Tools
		if tool := replay.FailedTool(model.Reason); tool != "" {
			tools["failed_tool_sha256"] = tool
		}
		var usage struct {
			Used replay.Resources `json:"used"`
		}
		if json.Unmarshal(model.Tools, &usage) == nil && usage.Used.Valid() {
			used.CPU += usage.Used.CPU
			used.Memory = max(used.Memory, usage.Used.Memory)
		}
		var controls struct {
			Passed bool `json:"passed"`
		}
		_ = json.Unmarshal(model.Controls, &controls)
		valid := controls.Passed && model.Reason == ""
		if valid && in.Policy != nil && slices.Contains(in.Lanes, "implementation") && replay.Collection(patch, in.Scenario) != "" {
			control, ok := replay.ActivationControl(in, model.Evaluations)
			tools["negative_control"] = control
			valid = ok
		}
		rec.Findings = intentJSON(replay.Compare(in, model.Evaluations, readings, valid))
	}
	tools["evaluation_ms"] = time.Since(start).Milliseconds()
	rec.Tools = intentJSON(tools)
	return rec, used
}

func intentBlocks(body string) (map[string]string, bool) {
	blocks := map[string]string{}
	invalid := false
	engineering.WalkWikiCode(body, func(lang string, b *ast.FencedCodeBlock, base int) {
		switch lang {
		case "intent-events", "vdmsl", "quint":
		default:
			return
		}
		src := []byte(body[base:])
		if _, exists := blocks[lang]; exists || strings.TrimSpace(string(b.Info.Text(src))) != lang {
			invalid = true
		}
		s := strings.TrimPrefix(strings.ReplaceAll(string(b.Lines().Value(src)), "\r\n", "\n"), "\ufeff")
		blocks[lang] = strings.TrimRight(s, "\n") + "\n"
	})
	return blocks, invalid
}

// Inspect only the execution manifest here. Evaluation and type checking belong
// to the model service. A broken declaration is distinct from ordinary prose.
func freezeIntent(body string) (in replay.Input, declared bool) {
	blocks, invalid := intentBlocks(body)
	declared = len(blocks) != 0
	if !declared {
		return
	}
	var manifest map[string]any
	raw := []byte(blocks["intent-events"])
	decoder := json.NewDecoder(strings.NewReader(blocks["intent-events"]))
	decoder.UseNumber()
	if !in.Manifest.Decode(raw) || decoder.Decode(&manifest) != nil || in.Schema != "intent.v1" || !replay.ValidLanes(in.Lanes) || len(in.Policies) == 0 || len(in.Scenario.Traces) == 0 || strings.TrimSpace(blocks["vdmsl"]) == "" {
		invalid = true
	}
	in.Markdown = body
	in.Spec = replay.Digest([]byte(blocks["vdmsl"] + blocks["quint"]))
	in.Events = replay.Hash(manifest)
	in.Invalid = invalid
	if invalid {
		in.Events = replay.Digest(raw)
		if !replay.ValidLanes(in.Lanes) {
			in.Lanes = []string{"design"}
		}
	}
	return
}
