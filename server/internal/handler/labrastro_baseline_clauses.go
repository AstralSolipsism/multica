package handler

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type clauseWriteOptions struct {
	receiptClause pgtype.UUID
	DraftKeys     []string            `json:"draft_clause_keys"`
	Edit          string              `json:"edit_kind_hint"`
	Hints         map[string][]string `json:"lineage_hints"`
}

func (s *engineeringState) clauseRows(ctx context.Context) ([]db.ProjectBaselineClause, error) {
	return s.q.ListBaselineClauses(ctx, db.ListBaselineClausesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
}

func (s *engineeringState) syncClauses(ctx context.Context, page db.ProjectBaselinePage, r db.ProjectBaselineRevision) error {
	opt := s.clauseWrite
	s.clauseWrite = clauseWriteOptions{}
	var previous []clauses.Section
	if page.LastRevisionNumber > 0 {
		old, err := s.wikiRevisionByNumber(ctx, page.ID, page.LastRevisionNumber)
		if err != nil {
			return err
		}
		if !old.ArchivedAt.Valid {
			previous = clauses.Sections(page.ID.String(), old.ContentMarkdown)
			// Seed pages that predate the clause ledger before applying their first diff.
			var exists bool
			if err = s.tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM project_baseline_clause WHERE workspace_id=$1 AND project_id=$2 AND page_id=$3)", r.WorkspaceID, r.ProjectID, page.ID).Scan(&exists); err != nil {
				return err
			}
			if !exists {
				if err = s.recordSections(ctx, old, nil, previous, clauseWriteOptions{}); err != nil {
					return err
				}
			}
		}
	}
	var next []clauses.Section
	if !r.ArchivedAt.Valid {
		next = clauses.Sections(page.ID.String(), r.ContentMarkdown)
	}
	return s.recordSections(ctx, r, previous, next, opt)
}

func validateClauseEdit(edit string) error {
	if edit != "" && edit != "editorial" && edit != "fact_sync" && edit != "contract_change" {
		return baselineError(422, "invalid_edit_kind")
	}
	return nil
}

func (s *engineeringState) recordSections(ctx context.Context, r db.ProjectBaselineRevision, previous, next []clauses.Section, opt clauseWriteOptions) error {
	if err := validateClauseEdit(opt.Edit); err != nil {
		return err
	}
	rows, err := s.clauseRows(ctx)
	if err != nil {
		return err
	}
	byKey := map[string]db.ProjectBaselineClause{}
	for _, c := range rows {
		if c.ClauseKind == "markdown_section" && (!c.Retired || !byKey[c.ClauseKey].ID.Valid) {
			byKey[c.ClauseKey] = c
		}
	}
	prior := map[string]clauses.Section{}
	renames := clauses.Renames(previous, next)
	for _, p := range previous {
		prior[p.Key] = p
	}
	drafts := map[string]bool{}
	for _, key := range opt.DraftKeys {
		drafts[key] = true
	}
	keys := map[string]bool{}
	for _, n := range next {
		keys[n.Key] = true
	}
	used := map[pgtype.UUID]bool{}
	for _, n := range next {
		c := byKey[n.Key]
		if !c.ID.Valid {
			c = byKey[renames[n.Key]]
		}
		if !c.ID.Valid {
			err = s.tx.QueryRow(ctx, `INSERT INTO project_baseline_clause(workspace_id,project_id,page_id,clause_key,title,clause_kind) VALUES($1,$2,$3,$4,$5,'markdown_section') RETURNING id`, r.WorkspaceID, r.ProjectID, r.PageID, n.Key, n.Title).Scan(&c.ID)
			if err != nil {
				return err
			}
		} else {
			if c.PageID != r.PageID && !c.Retired {
				return baselineError(409, "clause_key_in_use")
			}
			if err = s.lineage(ctx, r, c, c.PageID != r.PageID, c.Title != n.Title, []string{c.ID.String()}); err != nil {
				return err
			}
		}
		used[c.ID] = true
		byKey[n.Key] = c
		draft := drafts[n.Key]
		delete(drafts, n.Key)

		if !c.Retired && c.PageID == r.PageID && prior[n.Key].Hash == n.Hash {
			continue
		}

		if err = s.appendClause(ctx, r, c, prior[c.ClauseKey], n, opt, draft); err != nil {
			return err
		}
	}
	if len(drafts) > 0 {
		return baselineError(422, "unknown_draft_clause")
	}
	for _, c := range rows {
		if c.PageID != r.PageID || c.Retired || used[c.ID] || c.ClauseKind != "markdown_section" {
			continue
		}
		var ids []string
		for _, key := range opt.Hints[c.ClauseKey] {
			if !keys[key] {
				return baselineError(422, "invalid_clause_successor")
			}
			ids = append(ids, byKey[key].ID.String())
		}
		delete(opt.Hints, c.ClauseKey)
		if err = s.lineage(ctx, r, c, false, false, ids); err != nil {
			return err
		}
		if _, err = s.tx.Exec(ctx, `WITH retired AS (UPDATE project_baseline_clause_version SET version_state='retired' WHERE workspace_id=$2 AND project_id=$3 AND clause_id=$1 AND version_state IN ('draft','effective','approved_pending'))
 UPDATE project_baseline_clause SET retired=true,effective_version_id=null,approved_pending_version_id=null WHERE workspace_id=$2 AND project_id=$3 AND id=$1`, c.ID, r.WorkspaceID, r.ProjectID); err != nil {
			return err
		}
	}
	if len(opt.Hints) > 0 {
		return baselineError(422, "unknown_lineage_source")
	}
	return nil
}

func (s *engineeringState) lineage(ctx context.Context, r db.ProjectBaselineRevision, c db.ProjectBaselineClause, moved, renamed bool, ids []string) error {
	edges, err := clauses.Lineage(c.ID.String(), moved, renamed, ids)
	if err != nil {
		return baselineError(422, err.Error())
	}
	for _, e := range edges {
		_, err = s.tx.Exec(ctx, `INSERT INTO project_baseline_clause_lineage(workspace_id,project_id,revision_id,from_clause_id,to_clause_id,relation_kind) VALUES($1,$2,$3,$4,NULLIF($5::text,'')::uuid,$6)`, r.WorkspaceID, r.ProjectID, r.ID, c.ID, e.To, e.Relation)
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *engineeringState) appendClause(ctx context.Context, r db.ProjectBaselineRevision, c db.ProjectBaselineClause, previous, n clauses.Section, opt clauseWriteOptions, draft bool) error {
	var hash, state string
	var previouslyEffective bool
	var semantic pgtype.UUID
	var err error
	if c.PageID.Valid {
		err = s.tx.QueryRow(ctx, `SELECT content_sha256,version_state,semantic_version_id,effective_at IS NOT NULL FROM project_baseline_clause_version WHERE workspace_id=$1 AND project_id=$2 AND clause_id=$3 AND (version_state != 'retired' OR $4) ORDER BY created_at DESC LIMIT 1`, r.WorkspaceID, r.ProjectID, c.ID, c.Retired).Scan(&hash, &state, &semantic, &previouslyEffective)
		if err != nil {
			return err
		}
	}
	if state == "draft" && (hash != n.Hash || c.ClauseKey != n.Key) {
		if _, err = s.tx.Exec(ctx, "UPDATE project_baseline_clause_version SET version_state='retired' WHERE workspace_id=$2 AND project_id=$3 AND clause_id=$1 AND version_state='draft'", c.ID, r.WorkspaceID, r.ProjectID); err != nil {
			return err
		}
	}
	if !c.Retired && hash == n.Hash && c.PageID == r.PageID && c.ClauseKey == n.Key {
		return nil
	}
	id := uuid.NewString()
	edit := n.EditKind(previous, hash, opt.Edit, opt.receiptClause == c.ID)
	if edit == "contract_change" {
		semantic = parseUUID(id)
	}
	// A subsequent page save must never publish text from the draft lane.
	draft = draft || state == "draft" || c.ApprovedPendingVersionID.Valid || (c.Retired && !previouslyEffective)
	target := "effective"
	if draft {
		target = "draft"
	} else {
		if c.EffectiveVersionID.Valid {
			if _, err = s.tx.Exec(ctx, "UPDATE project_baseline_clause_version SET version_state='superseded' WHERE workspace_id=$2 AND project_id=$3 AND id=$1", c.EffectiveVersionID, r.WorkspaceID, r.ProjectID); err != nil {
				return err
			}
		}
		c.EffectiveVersionID = parseUUID(id)
	}
	_, err = s.tx.Exec(ctx, `WITH added AS (INSERT INTO project_baseline_clause_version(workspace_id,project_id,id,clause_id,revision_id,content_sha256,semantic_version_id,edit_kind,version_state,effective_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $9='effective' THEN clock_timestamp() END))
 UPDATE project_baseline_clause SET title=$10,page_id=$11,clause_key=$12,effective_version_id=$13,retired=false WHERE workspace_id=$1 AND project_id=$2 AND id=$4`, r.WorkspaceID, r.ProjectID, parseUUID(id), c.ID, r.ID, n.Hash, semantic, edit, target, n.Title, r.PageID, n.Key, c.EffectiveVersionID)
	return err
}

func (h *Handler) RegisterLabrastroBaselineClauseRoutes(r chi.Router) {
	if h.Bus != nil {
		h.Bus.Subscribe(protocol.EventIssueUpdated, h.onClauseIssueUpdated)
	}
	const base = "/api/projects/{id}/baseline/clauses"
	r.Get(base, h.baselineClauses)
	r.Get(base+"/{clauseId}", h.baselineClauses)
	r.Post(base+"/{clauseId}/pending-versions", h.baselineClauses)
	r.Post(base+"/{clauseId}/activate", h.baselineClauses)
	r.Get(base+"/{clauseId}/issues", h.LabrastroIssueBaselineBindings)
}

func (h *Handler) baselineClauses(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	s, ok := h.engineeringState(w, r, r.Method == http.MethodPost)
	if !ok {
		return
	}
	if s.tx != nil {
		defer s.tx.Rollback(ctx)
	}
	if err := s.wikiRequireEnabled(); err != nil {
		writeEngineeringError(w, err)
		return
	}
	id := chi.URLParam(r, "clauseId")
	actor, err := engineeringActor(r)
	a := &wikiAgentRequest{engineeringState: s, actor: actor}
	canDecide := err == nil && a.decider()
	run, _ := middleware.TaskRunFromContext(ctx)
	activate := strings.HasSuffix(r.URL.Path, "/activate")
	if run.IsolatedWikiTurn && (activate || r.Method == http.MethodGet) {
		a, err = s.wikiRequest(ctx, actor)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	if r.Method == http.MethodPost {
		if !canDecide && !(activate && run.IsolatedWikiTurn) {
			writeEngineeringError(w, baselineError(403, "engineering_not_decider"))
			return
		}
		var req struct {
			clauseApproval
			decisionSource
		}
		if !decodeEngineering(w, r, &req) {
			return
		}
		signer, err := h.signWikiDecision(ctx, a, req.decisionSource)
		if err == nil {
			err = s.transitionClause(r, id, req.clauseApproval, signer, activate)
		}
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		canDecide = true
	} else if missing, err := s.missingClausePages(ctx); err != nil {
		writeEngineeringError(w, err)
		return
	} else if len(missing) > 0 {
		// Recheck the current revisions under the project lock only for legacy pages.
		locked, ok := h.engineeringState(w, r, true)
		if !ok {
			return
		}
		defer locked.tx.Rollback(ctx)
		if err = locked.wikiRequireEnabled(); err == nil {
			err = locked.seedClauses(ctx)
		}
		if err == nil {
			err = locked.tx.Commit(ctx)
		}
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	if r.Method == http.MethodGet && run.IsolatedWikiTurn && a.binding.WikiAgentID == actor.id {
		p, err := a.permissions(ctx)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		// An isolated task may read another visible project's clauses.
		// Its own binding only permits activation in its project.
		task, turn, err := h.wikiTask(ctx, a, false)
		canDecide = err == nil && p.checkTurn(task, turn) == nil && p.Decide
	}
	executor := h.DB
	if s.tx != nil {
		executor = s.tx
	}
	q := r.URL.Query()
	var items []clauseView
	err = executor.QueryRow(ctx, `SELECT coalesce(jsonb_agg(to_jsonb(c) || jsonb_build_object('page',p.slug,
 'versions',v.versions,'lineage',coalesce(l.edges,'[]')) ORDER BY c.clause_key),'[]')
 FROM project_baseline_clause c JOIN project_baseline_page p ON p.id=c.page_id
 CROSS JOIN LATERAL (
 SELECT coalesce(jsonb_agg(snapshot ORDER BY created_at DESC),'[]') versions,
 bool_or(version_state=$6) matches
 FROM (SELECT x.created_at,x.version_state,to_jsonb(x)||jsonb_build_object('revision_number',r.revision_number,'page_id',r.page_id) snapshot
 FROM project_baseline_clause_version x JOIN project_baseline_revision r ON r.id=x.revision_id
 WHERE x.workspace_id=c.workspace_id AND x.project_id=c.project_id AND x.clause_id=c.id
 AND ($7 OR x.version_state IN ('effective','approved_pending','draft') OR x.version_state=$6)) versions
 ) v CROSS JOIN LATERAL (SELECT jsonb_agg(e ORDER BY e.created_at) edges FROM project_baseline_clause_lineage e
 WHERE e.workspace_id=c.workspace_id AND e.project_id=c.project_id AND (e.from_clause_id=c.id OR e.to_clause_id=c.id)) l
 WHERE c.workspace_id=$1 AND c.project_id=$2 AND ($3='' OR c.id::text=$3) AND ($4='' OR p.slug=$4)
 AND ($5='' OR c.clause_kind=$5) AND ($6='' OR v.matches) AND ($7 OR NOT c.retired OR $6='retired')`, s.project.WorkspaceID, s.project.ID, id, q.Get("page"), q.Get("kind"), q.Get("state"), id != "" || q.Get("include_history") == "true").Scan(&items)
	if err == nil {
		err = s.describeApprovals(r, executor, items, canDecide)
	}
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	var out any = items
	if id != "" {
		if len(items) == 0 {
			writeEngineeringError(w, baselineError(404, "clause_not_found"))
			return
		}
		out = items[0]
	}
	if s.tx != nil {
		if err = s.tx.Commit(ctx); err != nil {
			writeEngineeringError(w, err)
			return
		}
		h.intentProjectChanged(ctx, s.project.WorkspaceID, s.project.ID)
	}
	writeJSON(w, 200, out)
}

type clauseView struct {
	db.ProjectBaselineClause
	Page      string               `json:"page"`
	Lineage   json.RawMessage      `json:"lineage"`
	Versions  []*clauseVersionView `json:"versions"`
	Effective *clauseVersionView   `json:"effective"`
	Pending   *clauseVersionView   `json:"approved_pending"`
	CanDecide bool                 `json:"can_decide"`
}

type clauseVersionView struct {
	db.ProjectBaselineClauseVersion
	RevisionNumber   int32          `json:"revision_number"`
	PageID           pgtype.UUID    `json:"page_id"`
	Scope            *clauses.Scope `json:"applies_to_scope"`
	IssueIdentifiers []string       `json:"issue_identifiers,omitempty"`
	Restricted       int            `json:"restricted_count,omitempty"`
	triggered        bool
	Progress         *clauses.Progress `json:"activation_progress,omitempty"`
}

func (s *engineeringState) describeApprovals(r *http.Request, executor dbExecutor, items []clauseView, canDecide bool) error {
	var versions []*clauseVersionView
	for i := range items {
		c := &items[i]
		c.CanDecide = canDecide
		for _, v := range c.Versions {
			switch v.VersionState {
			case "effective":
				c.Effective = v
			case "approved_pending":
				c.Pending = v
			}
		}
		versions = append(versions, c.Versions...)
	}
	return s.describeVersions(r, executor, versions)
}

func (s *engineeringState) describeVersions(r *http.Request, executor dbExecutor, versions []*clauseVersionView) error {
	pending := make(map[pgtype.UUID]*clauseVersionView)
	var ids []pgtype.UUID
	for _, v := range versions {
		if v.VersionState == "approved_pending" {
			pending[v.ID] = v
		}
		if v.Scope != nil {
			ids = append(ids, v.Scope.IssueIDs...)
		}
	}
	// Count the whole approval before masking private or removed issues.
	if err := s.countClauseChanges(r.Context(), executor, pending, pgtype.UUID{}); err != nil || len(ids) == 0 {
		return err
	}
	visible, err := s.visibleClauseIssues(r, executor, ids)
	if err != nil {
		return err
	}
	for _, v := range versions {
		if v.Scope != nil {
			v.maskApproval(visible)
		}
	}
	return nil
}

// Proposal previews have no version ID until the decision is saved.
type approvalReceipt struct {
	ID               string            `json:"id,omitempty"`
	Clause           string            `json:"clause_id,omitempty"`
	Rule             string            `json:"activation_rule"`
	Scope            *clauses.Scope    `json:"applies_to_scope"`
	IssueIdentifiers []string          `json:"issue_identifiers,omitempty"`
	Restricted       int               `json:"restricted_count,omitempty"`
	Progress         *clauses.Progress `json:"activation_progress"`
}

func (v *clauseVersionView) receipt() approvalReceipt {
	return approvalReceipt{
		ID: uuidToString(v.ID), Clause: uuidToString(v.ClauseID), Rule: v.ActivationRule.String,
		Scope: v.Scope, IssueIdentifiers: v.IssueIdentifiers, Restricted: v.Restricted, Progress: v.Progress,
	}
}

func (s *engineeringState) pendingApprovals(r *http.Request, executor dbExecutor, targets []pgtype.UUID) ([]approvalReceipt, error) {
	if len(targets) == 0 {
		return nil, nil
	}
	var versions []*clauseVersionView
	err := executor.QueryRow(r.Context(), `SELECT coalesce(jsonb_agg(v ORDER BY v.clause_id),'[]')
 FROM project_baseline_clause_version v
 WHERE v.workspace_id=$1 AND v.project_id=$2 AND v.version_state='approved_pending'
 AND v.id=ANY($3::uuid[])`, s.project.WorkspaceID, s.project.ID, targets).Scan(&versions)
	if err != nil {
		return nil, err
	}
	if err := s.describeVersions(r, executor, versions); err != nil {
		return nil, err
	}
	receipts := make([]approvalReceipt, 0, len(versions))
	for _, v := range versions {
		receipts = append(receipts, v.receipt())
	}
	return receipts, nil
}

func (s *engineeringState) visibleClauseIssues(r *http.Request, executor dbExecutor, ids []pgtype.UUID) (map[pgtype.UUID]string, error) {
	ctx := r.Context()
	hidden, err := s.traceAccess(r)
	if err != nil {
		return nil, err
	}
	rows, err := executor.Query(ctx, `SELECT i.id, i.project_id, i.number FROM issue i
 WHERE i.workspace_id=$1 AND i.id=ANY($2::uuid[])
 AND NOT EXISTS (SELECT 1 FROM issue_baseline_clause_binding b
 WHERE b.workspace_id=i.workspace_id AND b.issue_id=i.id AND b.target_project_id=$3
 AND b.issue_project_id=ANY($4::uuid[]))`, s.project.WorkspaceID, ids, s.project.ID, hidden.Param())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	visible := make(map[pgtype.UUID]string)
	for rows.Next() {
		var id, project pgtype.UUID
		var number int32
		if err := rows.Scan(&id, &project, &number); err != nil {
			return nil, err
		}
		if hidden.CanSeeProject(project) {
			visible[id] = service.IssueIdentifier(s.issuePrefix, number)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return visible, nil
}

func (v *clauseVersionView) maskApproval(visible map[pgtype.UUID]string) {
	v.Scope.IssueIDs = slices.DeleteFunc(v.Scope.IssueIDs, func(id pgtype.UUID) bool {
		if label, ok := visible[id]; ok {
			v.IssueIdentifiers = append(v.IssueIdentifiers, label)
			return false
		}
		v.Restricted++
		if v.Progress != nil {
			delete(v.Progress.Bound, id.String())
		}
		return true
	})
	v.Scope.Required = slices.DeleteFunc(v.Scope.Required, func(id pgtype.UUID) bool { return visible[id] == "" })
}

func (s *engineeringState) missingClausePages(ctx context.Context) ([]db.ProjectBaselinePage, error) {
	pages, err := s.q.LabrastroListBaselinePages(ctx, db.LabrastroListBaselinePagesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		return nil, err
	}
	rows, err := s.clauseRows(ctx)
	if err != nil {
		return nil, err
	}
	known := map[pgtype.UUID]bool{}
	for _, c := range rows {
		known[c.PageID] = true
	}
	var missing []db.ProjectBaselinePage
	for _, p := range pages {
		if !known[p.ID] && !p.ArchivedAt.Valid {
			missing = append(missing, p)
		}
	}
	if len(missing) == 0 {
		return nil, nil
	}
	idx, err := s.cachedWikiIndex(ctx, pages)
	if err != nil {
		return nil, err
	}
	var candidates []db.ProjectBaselinePage
	for _, p := range missing {
		if len(idx.SectionsForSlug(p.Slug)) > 0 {
			candidates = append(candidates, p)
		}
	}
	return candidates, nil
}

func (s *engineeringState) seedClauses(ctx context.Context) error {
	missing, err := s.missingClausePages(ctx)
	if err != nil || len(missing) == 0 {
		return err
	}
	revs, err := s.wikiCurrentRevisions(ctx, missing)
	if err != nil {
		return err
	}
	for _, r := range revs {
		if err = s.recordSections(ctx, r, nil, clauses.Sections(r.PageID.String(), r.ContentMarkdown), clauseWriteOptions{}); err != nil {
			return err
		}
	}
	return nil
}

type clauseApproval struct {
	Replaces pgtype.UUID   `json:"replaces_pending_version_id"`
	Version  pgtype.UUID   `json:"clause_version_id"`
	Rule     string        `json:"activation_rule"`
	Scope    clauses.Scope `json:"applies_to_scope"`
}

func (s *engineeringState) validateApproval(r *http.Request, executor dbExecutor, req *clauseApproval) error {
	switch req.Scope.Kind {
	case "bound_issues":
		for _, issueID := range req.Scope.IssueIDs {
			if !issueID.Valid {
				return baselineError(422, "invalid_bound_issue")
			}
		}
		if len(req.Scope.IssueIDs) == 0 || req.Scope.Milestone != "" {
			return baselineError(422, "missing_bound_issues")
		}
	case "milestone":
		req.Scope.Milestone = clauses.NormalizeMilestone(req.Scope.Milestone)
		if req.Scope.Milestone == "" || len(req.Scope.IssueIDs) > 0 {
			return baselineError(422, "missing_milestone")
		}
	case "new_issues":
		if req.Scope.Milestone != "" || len(req.Scope.IssueIDs) > 0 {
			return baselineError(422, "invalid_clause_scope")
		}
	default:
		return baselineError(422, "invalid_clause_scope")
	}
	if req.Rule != "manual_decider" && req.Rule != "on_bound_issues_done" {
		return baselineError(422, "invalid_activation_rule")
	}
	if len(req.Scope.Required) > 0 {
		if req.Scope.Kind != "bound_issues" {
			return baselineError(422, "invalid_clause_scope")
		}
		visible, err := s.visibleClauseIssues(r, executor, req.Scope.Required)
		if err != nil {
			return err
		}
		for _, id := range req.Scope.Required {
			if visible[id] == "" || !slices.Contains(req.Scope.IssueIDs, id) {
				return baselineError(422, "invalid_required_issue")
			}
			delete(visible, id)
		}
	}
	return nil
}

func (s *engineeringState) transitionClause(r *http.Request, id string, req clauseApproval, signer wikiDecision, activate bool) error {
	ctx := r.Context()
	var c db.ProjectBaselineClause
	var hasRequired bool
	err := s.tx.QueryRow(ctx, `SELECT c.id,c.effective_version_id,c.approved_pending_version_id,
 COALESCE(v.applies_to_scope ? 'required_issue_ids',false)
 FROM project_baseline_clause c LEFT JOIN project_baseline_clause_version v
 ON v.workspace_id=c.workspace_id AND v.project_id=c.project_id AND v.id=c.approved_pending_version_id
 WHERE c.workspace_id=$1 AND c.project_id=$2 AND c.id::text=$3 AND NOT c.retired`, s.project.WorkspaceID, s.project.ID, id).Scan(&c.ID, &c.EffectiveVersionID, &c.ApprovedPendingVersionID, &hasRequired)
	if err != nil {
		return err
	}
	if activate {
		if !c.ApprovedPendingVersionID.Valid || req.Version != c.ApprovedPendingVersionID {
			return baselineError(409, "clause_pending_changed")
		}
		return s.activateClause(ctx, c, pgtype.UUID{}, signer)
	}
	// A client that cannot represent obligations must not replace them by omission.
	if (hasRequired || req.Replaces.Valid) && req.Replaces != c.ApprovedPendingVersionID {
		return baselineError(409, "clause_pending_changed")
	}
	if err := s.validateApproval(r, s.tx, &req); err != nil {
		return err
	}
	// A transaction can start before a competing action but acquire the project lock after it.
	tag, err := s.tx.Exec(ctx, `UPDATE project_baseline_clause_version SET version_state='approved_pending',activation_rule=$3,applies_to_scope=$4,approved_by=$5,approved_by_type=$8,approved_at=clock_timestamp() WHERE workspace_id=$6 AND project_id=$7 AND clause_id=$1 AND id=$2 AND version_state='draft'`, c.ID, req.Version, req.Rule, req.Scope, signer.id, s.project.WorkspaceID, s.project.ID, signer.kind)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return baselineError(409, "clause_draft_required")
	}
	_, err = s.tx.Exec(ctx, `WITH old AS (UPDATE project_baseline_clause_version SET version_state='retired' WHERE workspace_id=$4 AND project_id=$5 AND clause_id=$3 AND id=$1)
 UPDATE project_baseline_clause SET approved_pending_version_id=$2 WHERE workspace_id=$4 AND project_id=$5 AND id=$3`, c.ApprovedPendingVersionID, req.Version, c.ID, s.project.WorkspaceID, s.project.ID)
	return err
}

// The Wiki read and the locked transition use the same binding set, status
// categories and eligibility test. Load all pending versions in one batch.
func (s *engineeringState) countClauseChanges(ctx context.Context, executor dbExecutor, targets map[pgtype.UUID]*clauseVersionView, trigger pgtype.UUID) error {
	if len(targets) == 0 {
		return nil
	}
	var available bool
	if err := executor.QueryRow(ctx, "SELECT to_regclass('issue_baseline_clause_binding') IS NOT NULL").Scan(&available); err != nil || !available {
		return err
	}
	keys, err := issuestatus.ExpandCategories(ctx, s.q, s.project.WorkspaceID, []string{issuestatus.CategoryDone})
	if err != nil {
		return err
	}
	for _, v := range targets {
		v.Progress = &clauses.Progress{}
	}
	rows, err := executor.Query(ctx, `SELECT b.target_clause_version_id, b.clause_id, i.id, i.created_at, COALESCE(m.milestone::text, ''), (e.enabled IS TRUE AND i.status=ANY($4::text[]))
 FROM issue_baseline_clause_binding b
 JOIN issue i ON i.workspace_id=b.workspace_id AND i.id=b.issue_id AND i.project_id=b.issue_project_id
 LEFT JOIN project_engineering e ON e.workspace_id=b.workspace_id AND e.project_id=b.issue_project_id
 LEFT JOIN project_engineering_issue_milestone m ON m.workspace_id=b.workspace_id AND m.project_id=b.target_project_id AND m.issue_id=b.issue_id
 WHERE b.workspace_id=$1 AND b.target_project_id=$2 AND b.target_clause_version_id=ANY($3::uuid[]) AND b.relation_kind='changes'`,
		s.project.WorkspaceID, s.project.ID, slices.Collect(maps.Keys(targets)), keys)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var version, clause, id pgtype.UUID
		var created pgtype.Timestamptz
		var milestone string
		var completed bool
		if err := rows.Scan(&version, &clause, &id, &created, &milestone, &completed); err != nil {
			return err
		}
		v := targets[version]
		if v.ClauseID != clause || v.Scope == nil || !v.Scope.Applies(id, milestone, created.Time, v.ApprovedAt.Time) {
			continue
		}
		v.Progress.Count(v.Scope, id, completed)
		if completed && id == trigger {
			v.triggered = true
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, v := range targets {
		if v.Scope != nil {
			v.Progress.Evaluate(v.ActivationRule.String, v.Scope.Required)
		}
	}
	return nil
}

func (s *engineeringState) activateClause(ctx context.Context, c db.ProjectBaselineClause, trigger pgtype.UUID, signer wikiDecision) error {
	manual := !trigger.Valid
	var v clauseVersionView
	v.ID, v.ClauseID = c.ApprovedPendingVersionID, c.ID
	if err := s.tx.QueryRow(ctx, `SELECT activation_rule, applies_to_scope, approved_at
 FROM project_baseline_clause_version WHERE workspace_id=$1 AND project_id=$2 AND clause_id=$3 AND id=$4`,
		s.project.WorkspaceID, s.project.ID, c.ID, v.ID).Scan(&v.ActivationRule, &v.Scope, &v.ApprovedAt); err != nil {
		return err
	}
	rule := v.ActivationRule.String
	if err := s.countClauseChanges(ctx, s.tx, map[pgtype.UUID]*clauseVersionView{v.ID: &v}, trigger); err != nil {
		return err
	}
	// An unrelated completion must not promote work finished before approval.
	if !manual && !v.triggered {
		return nil
	}
	if v.Progress == nil {
		return baselineError(409, "clause_changes_incomplete")
	}
	heads := clauses.Heads{Effective: c.EffectiveVersionID.String(), Pending: c.ApprovedPendingVersionID.String()}
	if _, err := heads.Activate(rule, manual, *v.Progress); err != nil {
		if !manual {
			return nil
		}
		return baselineError(409, err.Error())
	}
	_, err := s.tx.Exec(ctx, `WITH old AS (UPDATE project_baseline_clause_version SET version_state='superseded' WHERE workspace_id=$4 AND project_id=$5 AND clause_id=$3 AND id=$1),
 discarded AS (UPDATE project_baseline_clause_version SET version_state='retired' WHERE clause_id=$3 AND version_state='draft' AND workspace_id=$4 AND project_id=$5),
 activated AS (UPDATE project_baseline_clause_version SET version_state='effective',effective_at=clock_timestamp(),
 activated_by_type=NULLIF($6,''), activated_by=$7, activation_task_id=$8, activation_input_id=$9, activation_member_id=$10, activation_reason=$11
 WHERE workspace_id=$4 AND project_id=$5 AND clause_id=$3 AND id=$2)
 UPDATE project_baseline_clause SET effective_version_id=$2,approved_pending_version_id=null WHERE workspace_id=$4 AND project_id=$5 AND id=$3`, c.EffectiveVersionID, c.ApprovedPendingVersionID, c.ID, s.project.WorkspaceID, s.project.ID,
		signer.kind, signer.id, signer.task, signer.input, signer.member, signer.reason)
	return err
}

func (h *Handler) onClauseIssueUpdated(event events.Event) {
	fields, _ := event.Payload.(map[string]any)
	issue, ok := fields["issue"].(IssueResponse)
	if !ok || fields["status_changed"] != true || issue.StatusCategory != issuestatus.CategoryDone {
		return
	}
	workspaceID, err := util.ParseUUID(event.WorkspaceID)
	if err != nil {
		return
	}
	issueID, err := util.ParseUUID(issue.ID)
	if err != nil {
		return
	}
	if err = h.activateCompletedClauses(context.Background(), db.Issue{ID: issueID, WorkspaceID: workspaceID}); err != nil {
		slog.Warn("clause activation failed", "issue_id", issue.ID, "error", err)
	}
}

// Run after the issue commits so accepting a pending version never depends
// on its activation. Lock affected projects in stable order and recheck all
// changes bindings under the same project lock used for manual activation.
func (h *Handler) activateCompletedClauses(ctx context.Context, issue db.Issue) error {
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var installed bool
	if err = tx.QueryRow(ctx, "SELECT to_regclass('issue_baseline_clause_binding') IS NOT NULL").Scan(&installed); err != nil || !installed {
		return err
	}
	rows, err := tx.Query(ctx, `SELECT DISTINCT b.target_project_id FROM issue_baseline_clause_binding b
 JOIN project_engineering e ON e.workspace_id=b.workspace_id AND e.project_id=b.issue_project_id AND e.enabled
 JOIN project_engineering t ON t.workspace_id=b.workspace_id AND t.project_id=b.target_project_id AND t.enabled
 WHERE b.workspace_id=$1 AND b.issue_id=$2 AND b.relation_kind='changes' ORDER BY b.target_project_id`, issue.WorkspaceID, issue.ID)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[pgtype.UUID])
	if err != nil || len(ids) == 0 {
		return err
	}
	s := engineeringState{tx: tx, q: h.Queries.WithTx(tx)}
	if _, err = s.q.LockWorkspaceForChatSessionCreate(ctx, issue.WorkspaceID); err != nil {
		return err
	}
	for _, id := range ids {
		s.project, err = s.q.LabrastroLockEngineeringProject(ctx, db.LabrastroLockEngineeringProjectParams{WorkspaceID: issue.WorkspaceID, ID: id})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		rows, err = tx.Query(ctx, `SELECT c.id,c.effective_version_id,c.approved_pending_version_id FROM project_baseline_clause c
 JOIN project_baseline_clause_version v ON v.id=c.approved_pending_version_id
 JOIN issue_baseline_clause_binding b ON b.workspace_id=c.workspace_id AND b.target_project_id=c.project_id AND b.target_clause_version_id=v.id AND b.clause_id=c.id
 JOIN project_engineering e ON e.workspace_id=c.workspace_id AND e.project_id=c.project_id AND e.enabled
 WHERE c.workspace_id=$1 AND c.project_id=$2 AND b.issue_id=$3 AND b.relation_kind='changes' AND v.activation_rule='on_bound_issues_done'`, issue.WorkspaceID, id, issue.ID)
		if err != nil {
			return err
		}
		targets, err := pgx.CollectRows(rows, pgx.RowToStructByNameLax[db.ProjectBaselineClause])
		if err != nil {
			return err
		}
		for _, c := range targets {
			if err = s.activateClause(ctx, c, issue.ID, wikiDecision{}); err != nil {
				return err
			}
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	for _, id := range ids {
		h.intentProjectChanged(ctx, issue.WorkspaceID, id)
	}
	return nil
}
