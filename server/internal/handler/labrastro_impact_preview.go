package handler

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/engineering/followup"
	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) RegisterLabrastroImpactPreviewRoutes(r chi.Router) {
	r.Post("/api/projects/{id}/baseline/impact-preview", h.impactPreview)
}

type impactRequest struct {
	traceability.ImpactSelection
	Page  string  `json:"page_slug"`
	Issue string  `json:"issue_id"`
	Base  int32   `json:"base_revision_number"`
	Draft *string `json:"draft_markdown"`
	Edit  string  `json:"edit_kind_hint"`
	From  int32   `json:"from_revision"`
	To    int32   `json:"to_revision"`
	// Accept the editor's write shape as well as the preview protocol.
	Content      *string `json:"content_markdown"`
	BaseRevision int32   `json:"base_revision"`
}

func (q *impactRequest) validate() error {
	if q.BaseRevision != 0 && q.Base != 0 || q.Content != nil && q.Draft != nil {
		return baselineError(400, "invalid_request")
	}
	if q.Content != nil {
		q.Draft = q.Content
	}
	if q.BaseRevision != 0 {
		q.Base = q.BaseRevision
	}
	if q.Page == "" || q.From < 0 || q.To < 0 || q.Base < 0 || (q.Draft != nil) != (q.Base > 0) ||
		(q.From > 0 && q.To == 0) || (q.Source == "") != (q.Target == "") ||
		q.Draft != nil && (q.From != 0 || q.To != 0 || q.Issue != "") ||
		q.Issue != "" && (q.From != 0 || q.To != 0 || q.Section != "" || q.Component != "" || q.Source != "") ||
		q.Edit != "" && q.Draft == nil {
		return baselineError(400, "invalid_request")
	}
	n := 0
	for _, v := range []string{q.Clause, q.Section, q.Component, q.Source} {
		if v != "" {
			n++
		}
	}
	if n > 1 || n == 0 && q.To > 0 && q.From == 0 {
		return baselineError(400, "invalid_request")
	}
	if q.Draft != nil {
		if err := validateClauseEdit(q.Edit); err != nil {
			return err
		}
		return engineering.ValidateContent(*q.Draft)
	}
	return nil
}

func (h *Handler) impactPreview(w http.ResponseWriter, r *http.Request) {
	s := h.c4Reader(w, r)
	if s == nil {
		return
	}
	hidden, err := s.traceAccess(r)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	var req struct {
		impactRequest
		Proposal pgtype.UUID    `json:"proposal_id"`
		Scope    *clauses.Scope `json:"applies_to_scope"`
		Rule     string         `json:"activation_rule"`
	}
	if !decodeEngineering(w, r, &req) {
		return
	}
	q := req.impactRequest
	var proposalSection string
	if req.Proposal.Valid {
		if q.Page == "" || q != (impactRequest{Page: q.Page}) {
			writeEngineeringError(w, baselineError(400, "invalid_request"))
			return
		}
		pages, i, ok := s.wikiResolvePage(r.Context(), w, q.Page)
		if !ok {
			return
		}
		page := pages[i]
		p, err := s.q.GetIntentProposal(r.Context(), db.GetIntentProposalParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, PageID: page.ID, ID: req.Proposal})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		rev, err := s.wikiRevisionByNumber(r.Context(), page.ID, page.LastRevisionNumber)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		if rev.RevisionNumber != p.BaseRevisionNumber {
			s.writeWikiConflict(w, rev)
			return
		}
		body, err := clauses.ChangeBody(page.ID.String(), rev.ContentMarkdown, p.Section, p.ContentMarkdown)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		q.Base, q.Draft, q.Edit = p.BaseRevisionNumber, &body, "contract_change"
		proposalSection = p.Section
	}
	p := h.buildImpactPreview(w, r, s, hidden, q)
	if p == nil {
		return
	}
	var targets []pgtype.UUID
	for _, change := range p.Changes {
		if target, ok := p.pending[change.ClauseID]; ok {
			targets = append(targets, target)
		}
	}
	approvals, err := s.pendingApprovals(r, h.DB, targets, nil)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if req.Scope != nil || req.Rule != "" {
		if !req.Proposal.Valid || req.Scope == nil {
			writeEngineeringError(w, baselineError(400, "invalid_request"))
			return
		}
		approval := clauseApproval{Scope: *req.Scope, Rule: req.Rule}
		if err := s.validateApproval(r, h.DB, &approval); err != nil {
			writeEngineeringError(w, err)
			return
		}
		// A proposal has no target version yet. Existing bindings cannot fulfill it.
		v := &clauseVersionView{Scope: &approval.Scope, Progress: &clauses.Progress{}}
		v.ClauseID = p.catalog.refs[p.page.Slug+"#"+proposalSection].ID
		v.ActivationRule = pgtype.Text{String: approval.Rule, Valid: true}
		v.Progress.Evaluate(approval.Rule, approval.Scope.Required)
		v.Progress.CanActivate = false
		if err := s.describeVersions(r, h.DB, []*clauseVersionView{v}); err != nil {
			writeEngineeringError(w, err)
			return
		}
		approvals = []approvalReceipt{v.receipt()}
	}
	actions, recorded, err := h.previewImpactActions(r.Context(), s, hidden, followup.Candidates(p.ImpactPreviewResult, p.scopes))
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, struct {
		*traceability.ImpactPreviewResult
		Approvals       []approvalReceipt `json:"approvals,omitempty"`
		BasisRevisionID string            `json:"basis_revision_id,omitempty"`
		Actions         []followup.Action `json:"actions,omitempty"`
		Recorded        []impactReceipt   `json:"recorded_actions,omitempty"`
	}{p.ImpactPreviewResult, approvals, uuidToString(p.before.ID), actions, recorded})
}

func (h *Handler) previewImpactActions(ctx context.Context, s *engineeringState, hidden projectaccess.Hidden, actions []followup.Action) ([]followup.Action, []impactReceipt, error) {
	keys := make([]string, len(actions))
	for i, a := range actions {
		keys[i] = a.Key
	}
	recorded, err := s.recordedImpacts(ctx, hidden, keys)
	if err != nil {
		return nil, nil, err
	}
	var receipts []impactReceipt
	var issues []pgtype.UUID
	pending := actions[:0]
	for _, a := range actions {
		if receipt, ok := recorded[a.Key]; ok {
			if receipt.Key != "" {
				receipts = append(receipts, receipt)
			}
			continue
		}
		pending = append(pending, a)
		if a.Kind == followup.Notify {
			issues = append(issues, parseUUID(a.IssueID))
		}
	}
	if len(issues) == 0 {
		return pending, receipts, nil
	}
	// A read-only availability hint for all pending reminders. ImpactDiscussion
	// selects and locks the actual thread only after the user confirms.
	var missing []string
	err = h.DB.QueryRow(ctx, `SELECT ARRAY(
  SELECT i.id::text FROM unnest($2::uuid[]) AS i(id)
  WHERE NOT EXISTS (
    SELECT 1 FROM comment c WHERE c.workspace_id=$1 AND c.issue_id=i.id AND c.parent_id IS NULL
      AND c.deleted_at IS NULL AND c.resolved_at IS NULL AND c.type='comment' AND c.question IS NULL
  )
)`, s.project.WorkspaceID, issues).Scan(&missing)
	if err != nil {
		return nil, nil, err
	}
	noThread := make(map[string]bool, len(missing))
	for _, id := range missing {
		noThread[id] = true
	}
	for i, a := range pending {
		pending[i].NoThread = noThread[a.IssueID]
	}
	return pending, receipts, nil
}

func (h *Handler) buildImpactPreview(w http.ResponseWriter, r *http.Request, s *engineeringState, hidden projectaccess.Hidden, q impactRequest) *impactComparison {
	if err := q.validate(); err != nil {
		writeEngineeringError(w, err)
		return nil
	}
	var issue pgtype.UUID
	if q.Issue != "" {
		var ok bool
		issue, ok = parseUUIDOrBadRequest(w, q.Issue, "issue_id")
		if !ok {
			return nil
		}
	}
	ctx := r.Context()
	catalog, err := s.c4Catalog(ctx)
	if err != nil {
		writeEngineeringError(w, err)
		return nil
	}
	i := wikiPageRef(catalog.pages, q.Page)
	if i < 0 {
		writeEngineeringError(w, pgx.ErrNoRows)
		return nil
	}
	page := catalog.pages[i]
	var before, after db.ProjectBaselineRevision
	lookup := q.Draft == nil && q.From == 0 && !issue.Valid && q.ImpactSelection != (traceability.ImpactSelection{})
	switch {
	case q.Draft != nil:
		target, ok := s.wikiWriteTarget(ctx, w, q.Page, q.Base, true)
		if !ok {
			return nil
		}
		kind := "content"
		if q.Section != "" {
			kind = "section"
		}
		if !s.wikiCheckConflict(w, target, kind, q.Section) {
			return nil
		}
		before = target.current
		after.PageID = page.ID
		after.ContentMarkdown = *q.Draft
		if q.Section != "" {
			after.ContentMarkdown, err = engineering.MergeSection(before.ContentMarkdown, q.Section, *q.Draft, false)
			// The merge has already isolated the subtree, including its children.
			q.Section = ""
		}
	case issue.Valid:
		before, after, err = s.changeIssueRevisions(ctx, hidden, issue, page, &q)
	default:
		if q.To == 0 {
			q.To = page.LastRevisionNumber
			if !lookup {
				q.From = q.To - 1
			}
		}
		after, err = s.wikiRevisionByNumber(ctx, page.ID, q.To)
		if err == nil && q.From > 0 {
			before, err = s.wikiRevisionByNumber(ctx, page.ID, q.From)
		}
	}
	if err != nil {
		writeEngineeringError(w, err)
		return nil
	}
	p, err := h.compareImpact(ctx, s, hidden, catalog, page, before, after, q, lookup)
	if err != nil {
		writeEngineeringError(w, err)
		return nil
	}
	return p
}

func (h *Handler) compareImpact(ctx context.Context, s *engineeringState, hidden projectaccess.Hidden, catalog c4Catalog, page db.ProjectBaselinePage, before, after db.ProjectBaselineRevision, q impactRequest, lookup bool) (*impactComparison, error) {
	p := &impactComparison{
		ImpactPreviewResult: traceability.NewImpactPreview(page.Slug, before.RevisionNumber, after.RevisionNumber, uuidToString(after.ID)),
		page:                page, catalog: catalog, before: before, after: after, routes: map[string][]string{}, components: map[string][]string{},
		versions: map[string]impactVersions{}, scopes: map[string]*followup.Scope{},
	}
	exec := h.DB
	if s.tx != nil {
		exec = s.tx
	}
	if err := p.compare(ctx, exec, q, lookup); err != nil {
		return nil, err
	}
	if slices.ContainsFunc(p.Changes, traceability.SemanticChange.Propagates) {
		if err := p.trace(ctx, h, s, hidden); err != nil {
			return nil, err
		}
	}
	p.Uncertainties.Unmapped = uniqueStrings(p.Uncertainties.Unmapped)
	p.Uncertainties.Unregistered = uniqueStrings(p.Uncertainties.Unregistered)
	p.Classify()
	return p, nil
}

// Resolve the pinned revisions on the binding, including the original page
// of a moved clause. Never trust revision numbers supplied by an issue view.
func (s *engineeringState) changeIssueRevisions(ctx context.Context, hidden projectaccess.Hidden, issue pgtype.UUID, page db.ProjectBaselinePage, q *impactRequest) (before, after db.ProjectBaselineRevision, err error) {
	rows, err := s.traceBindings(ctx, pgtype.UUID{}, issue, pgtype.UUID{})
	if err != nil {
		return before, after, err
	}
	var match *db.ListIssueBaselineClauseBindingsRow
	for i, b := range rows {
		if b.RelationKind != "changes" || b.PageID != page.ID || !bindingVisible(hidden, b) ||
			q.Clause != "" && q.Clause != b.ClauseID.String() && q.Clause != b.ClauseKey {
			continue
		}
		if match != nil {
			return before, after, baselineError(400, "clause_required")
		}
		match = &rows[i]
	}
	if match == nil {
		return before, after, pgx.ErrNoRows
	}
	q.Clause = match.ClauseID.String()
	basis, err := s.q.GetIssueBaselineBindingClauseVersion(ctx, db.GetIssueBaselineBindingClauseVersionParams{
		WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ClauseID: match.ClauseID, ID: match.BasisID})
	if err != nil {
		return before, after, err
	}
	before, err = s.q.LabrastroGetBaselineRevision(ctx, db.LabrastroGetBaselineRevisionParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: basis.RevisionID})
	if err == nil {
		after, err = s.wikiRevisionByNumber(ctx, page.ID, match.TargetRevisionNumber)
	}
	return before, after, err
}

type impactVersions struct {
	basis, target            pgtype.UUID
	fromSemantic, toSemantic pgtype.UUID
	pending                  bool
	scope                    clauses.Scope
	approved                 pgtype.Timestamptz
}

func (v impactVersions) applies(b traceBinding) bool {
	if b.Historical || b.targetSemantic != v.fromSemantic {
		return false
	}
	if b.IssueStatusCategory == issuestatus.CategoryUnstarted && b.RelationKind == "changes" && b.basisSemantic == v.toSemantic {
		return false // A changes binding must retain two distinct semantic versions.
	}
	return !v.pending || v.scope.Applies(parseUUID(b.IssueID), b.milestone, b.created.Time, v.approved.Time)
}

type impactComparison struct {
	versions map[string]impactVersions
	pending  map[string]pgtype.UUID
	scopes   map[string]*followup.Scope
	*traceability.ImpactPreviewResult
	page               db.ProjectBaselinePage
	catalog            c4Catalog
	before, after      db.ProjectBaselineRevision
	models             [2]c4.C4CanvasModel
	routes, components map[string][]string
}

type impactRevision struct {
	contractRevision
	hashes map[string]string
}

func newImpactRevision(page, content string) impactRevision {
	var r impactRevision
	r.sections = clauses.Sections(page, content)
	r.hashes = make(map[string]string, len(r.sections))
	for _, section := range r.sections {
		r.hashes[section.Key] = section.Hash
	}
	return r
}

func (r impactRevision) sectionKey(ref c4Clause, hash string) string {
	key := ref.Key
	// Only implicit headings can change keys on rename. Never match an
	// explicit clause to a different heading just because the text agrees.
	if _, exists := r.hashes[key]; !exists && key != ref.Anchor {
		section, err := r.section(key, hash)
		if err != nil || section.Explicit {
			return ""
		}
		key = section.Key
	}
	if r.hashes[key] != hash {
		return ""
	}
	return key
}

// A row written by the endpoint always wins. Otherwise the latest draft and
// the last effective version can match the same text. Prefer the latter only
// if activation displaced the draft by the time the endpoint was saved.
func (p *impactComparison) impactSections(ctx context.Context, exec dbExecutor) ([2][]traceability.ClauseSnapshot, error) {
	before, after := p.before, p.after
	var pair [2][]traceability.ClauseSnapshot
	var docs [2]impactRevision
	for i, r := range []db.ProjectBaselineRevision{before, after} {
		if r.ArchivedAt.Valid {
			continue
		}
		docs[i] = newImpactRevision(r.PageID.String(), r.ContentMarkdown)
	}
	type version struct {
		id, semantic, edit, hash    string
		versionID, sourceRevisionID pgtype.UUID
		state                       string
		scope                       []byte
		approved, effective         pgtype.Timestamptz
		lineage                     []string
	}
	byKey := [2]map[string]string{{}, {}}
	byClause := [2]map[string]version{{}, {}}
	// Revision numbers are page-local. A move starts the comparison on
	// the destination page at its first revision, through the pinned target.
	lineageStart := before.RevisionNumber
	if before.PageID != after.PageID {
		lineageStart = 0
	}
	rows, err := exec.Query(ctx, `WITH endpoints AS (
 SELECT id,workspace_id,project_id,page_id,revision_number,created_at FROM project_baseline_revision
 WHERE workspace_id=$1 AND project_id=$2 AND id IN ($3,$4)
), snapshots AS (
 SELECT e.id, v.clause_id,v.content_sha256,v.semantic_version_id,v.edit_kind,
 v.id AS version_id, v.version_state, v.applies_to_scope, v.approved_at, v.effective_at, r.revision_number,
 CASE WHEN r.id=e.id THEN 0
      WHEN v.effective_at BETWEEN max(r.created_at) OVER history AND e.created_at THEN 1
      ELSE 2 END AS priority,
 max(r.revision_number) OVER history AS latest,
 max(r.revision_number) FILTER (WHERE v.effective_at IS NOT NULL) OVER history AS last_effective
 FROM endpoints e JOIN project_baseline_revision r ON r.workspace_id=e.workspace_id AND r.project_id=e.project_id AND r.page_id=e.page_id AND r.revision_number<=e.revision_number
 JOIN project_baseline_clause_version v ON v.workspace_id=r.workspace_id AND v.project_id=r.project_id AND v.revision_id=r.id
 WINDOW history AS (PARTITION BY e.id,v.clause_id)
)
SELECT s.id,s.clause_id::text,s.content_sha256,s.semantic_version_id::text,s.edit_kind,
 s.version_id,origin.revision_id,s.version_state,s.applies_to_scope,s.approved_at,s.effective_at,
 ARRAY(SELECT l.relation_kind || coalesce(' '||t.clause_key,'') FROM project_baseline_clause_lineage l
 JOIN project_baseline_revision r ON r.workspace_id=l.workspace_id AND r.project_id=l.project_id AND r.id=l.revision_id
 LEFT JOIN project_baseline_clause t ON t.workspace_id=l.workspace_id AND t.project_id=l.project_id AND t.id=l.to_clause_id AND t.id<>l.from_clause_id
 WHERE l.workspace_id=$1 AND l.project_id=$2 AND l.from_clause_id=s.clause_id AND r.page_id=$5 AND $3 IS NOT NULL AND $4 IS NOT NULL
 AND r.revision_number>LEAST($6::int,$7::int) AND r.revision_number<=GREATEST($6,$7) ORDER BY l.created_at)
FROM snapshots s
JOIN project_baseline_clause_version origin ON origin.workspace_id=$1 AND origin.project_id=$2
 AND origin.clause_id=s.clause_id AND origin.id=s.semantic_version_id
WHERE s.revision_number IN (s.latest,s.last_effective)
ORDER BY s.clause_id,s.priority,s.revision_number DESC`, p.page.WorkspaceID, p.page.ProjectID, before.ID, after.ID, after.PageID, lineageStart, after.RevisionNumber)
	if err != nil {
		return pair, err
	}
	defer rows.Close()
	for rows.Next() {
		var id pgtype.UUID
		var v version
		if err := rows.Scan(&id, &v.id, &v.hash, &v.semantic, &v.edit, &v.versionID, &v.sourceRevisionID, &v.state, &v.scope, &v.approved, &v.effective, &v.lineage); err != nil {
			return pair, err
		}
		// A draft preview needs the same non-retired basis as appendClause.
		// Saved comparisons still resolve the version at each historical endpoint.
		if !after.ID.Valid && v.state == "retired" {
			continue
		}
		i := 0
		if id == after.ID {
			i = 1
		}
		if _, matched := byClause[i][v.id]; matched {
			continue
		}
		key := docs[i].sectionKey(p.catalog.refs[v.id], v.hash)
		if key == "" {
			continue
		}
		byKey[i][key] = v.id
		byClause[i][v.id] = v
	}
	if err = rows.Err(); err != nil {
		return pair, err
	}
	if before.ID == after.ID {
		byKey[0], byClause[0] = byKey[1], byClause[1]
	}
	// A lookup can display a pending decision even without an effective
	// basis. Only a saved contract change can authorize follow-up work.
	p.pending = make(map[string]pgtype.UUID)
	for _, id := range byKey[1] {
		from, to := byClause[0][id], byClause[1][id]
		if to.state == "approved_pending" {
			p.pending[id] = to.versionID
		}
		if !from.effective.Valid || from.semantic == to.semantic || (to.state != "effective" && to.state != "approved_pending") {
			continue
		}
		v := impactVersions{
			basis: from.versionID, target: to.versionID,
			fromSemantic: parseUUID(from.semantic), toSemantic: parseUUID(to.semantic),
			pending: to.state == "approved_pending", approved: to.approved,
		}
		if v.pending || len(to.scope) > 0 {
			if err := json.Unmarshal(to.scope, &v.scope); err != nil {
				return pair, err
			}
		}
		p.versions[id] = v
		p.scopes[id] = &followup.Scope{SourceRevisionID: to.sourceRevisionID.String(), Bindings: map[string]bool{}}
	}
	renames := clauses.Renames(docs[0].sections, docs[1].sections)
	for i, doc := range docs {
		for _, section := range doc.sections {
			v := byClause[i][byKey[i][section.Key]]
			if v.id == "" {
				ref := p.catalog.refs[section.Key]
				if !ref.ID.Valid && i == 1 {
					ref = p.catalog.refs[renames[section.Key]]
				}
				v.id = uuidToString(ref.ID)
				if !ref.ID.Valid {
					// Legacy pages are seeded from their current sections on first write.
					v.hash = section.Hash
				}
			}
			pair[i] = append(pair[i], traceability.ClauseSnapshot{Section: section, ID: v.id, Semantic: v.semantic, Edit: v.edit, BasisHash: v.hash, Lineage: v.lineage})
		}
	}
	return pair, nil
}

func (p *impactComparison) compare(ctx context.Context, exec dbExecutor, q impactRequest, lookup bool) error {
	for i, rev := range []*db.ProjectBaselineRevision{&p.before, &p.after} {
		if rev.ArchivedAt.Valid {
			rev.ContentMarkdown = ""
		}
		model, err := wikiC4Model(ctx, p.page, *rev)
		if err != nil {
			return err
		}
		if len(model.Diagnostics) > 0 {
			return baselineError(422, "c4_invalid_revision")
		}
		p.models[i] = model
	}
	found := p.CompareModel(p.models[0], p.models[1], q.ImpactSelection, lookup)
	if q.Component == "" && q.Source == "" {
		pair, err := p.impactSections(ctx, exec)
		if err != nil {
			return err
		}
		if p.CompareSections(pair[0], pair[1], q.ImpactSelection, q.Edit, lookup) {
			found = true
		}
	}
	if q.ImpactSelection != (traceability.ImpactSelection{}) && !found {
		return pgx.ErrNoRows
	}
	if !lookup && q.ImpactSelection == (traceability.ImpactSelection{}) && len(p.Changes) == 0 && p.models[0].SHA == "" && p.models[1].SHA == "" {
		diff, err := engineering.Compute(p.before.ContentMarkdown, p.after.ContentMarkdown, p.From)
		if err != nil {
			return err
		}
		if len(diff.Added)+len(diff.Removed)+len(diff.Modified) > 0 {
			p.Changes = append(p.Changes, traceability.SemanticChange{Kind: "page", Ref: p.Page, Operation: "modified", Edit: "contract_change", Reason: "clause_equivalence_unproven"})
		}
	}
	return nil
}

func (p *impactComparison) collectPaths(ctx context.Context, s *engineeringState) error {
	page, catalog := p.page, p.catalog
	routes, components := p.routes, p.components
	// Resolve new draft anchors and removals against the endpoint where
	// they exist. Other pages always use the current project snapshot.
	idx, err := s.cachedWikiIndex(ctx, catalog.pages)
	if err != nil {
		return err
	}
	indexes := map[pgtype.UUID]*engineering.WikiIndex{page.CurrentRevisionID: idx}
	for _, c := range p.Changes {
		if !c.Propagates() {
			continue
		}
		switch c.Kind {
		case "section", "page":
			anchor := c.Ref
			if c.Kind == "page" {
				anchor = ""
			}
			ref := traceability.WikiRef(page.Slug, anchor)
			if c.ClauseID != "" {
				routes[c.ClauseID] = []string{ref}
			} else {
				p.Uncertainties.Unregistered = append(p.Uncertainties.Unregistered, ref)
			}
			rev := p.after
			if c.Operation == "removed" {
				rev = p.before
			}
			if indexes[rev.ID] == nil {
				contents, _, err := s.wikiContents(ctx)
				if err != nil {
					return err
				}
				contents = slices.DeleteFunc(contents, func(v engineering.WikiPageContent) bool { return v.Slug == page.Slug })
				indexes[rev.ID] = engineering.NewWikiIndex(append(contents, engineering.WikiPageContent{
					Slug: page.Slug, Title: cmp.Or(rev.Title, page.Title), Content: rev.ContentMarkdown,
				}))
			}
			p.Callers(indexes[rev.ID], p.Page, anchor, nil)
		case "component":
			components[c.Ref] = []string{page.Slug + "#" + c.Ref}
		case "edge":
			e := c.Edge.After
			if e == nil {
				e = c.Edge.Before
			}
			for _, id := range []string{e.Source, e.Target} {
				if components[id] == nil {
					components[id] = []string{c.Ref, page.Slug + "#" + id}
				}
			}
		}
	}
	p.componentPaths(idx)
	for _, path := range p.Paths {
		ref := catalog.refs[path[len(path)-1]]
		if ref.ID.Valid && routes[ref.ID.String()] == nil {
			routes[ref.ID.String()] = path
		}
	}
	return nil
}

// Both endpoints supply clause links, including removed mappings. Follow
// each linked Wiki section once, even if both models refer to it.
func (p *impactComparison) componentPaths(idx *engineering.WikiIndex) {
	if len(p.components) == 0 {
		return
	}
	for i, model := range p.models {
		owners, err := c4.NewOwnership(model)
		if err != nil {
			p.Uncertainties.Unmapped = append(p.Uncertainties.Unmapped, model.PageSlug)
			continue
		}
		for _, c := range owners.Components {
			path := p.components[c.FQN]
			if path == nil {
				continue
			}
			refs := componentItem(c, p.catalog.refs).Clauses
			if i == 1 {
				key := c.PageSlug + "#" + c.FQN
				if len(c.Paths) == 0 {
					p.Uncertainties.Unmapped = append(p.Uncertainties.Unmapped, key)
				}
				if len(refs) == 0 {
					p.Uncertainties.Unregistered = append(p.Uncertainties.Unregistered, key)
				}
			}
			for _, ref := range refs {
				if !ref.ID.Valid {
					p.Uncertainties.Unmapped = append(p.Uncertainties.Unmapped, ref.Key)
					continue
				}
				if p.routes[ref.ID.String()] == nil {
					p.routes[ref.ID.String()] = append(path, ref.Page+"#"+ref.Anchor)
					p.Callers(idx, ref.Page, ref.Anchor, path)
				}
			}
		}
	}
}

func (p *impactComparison) trace(ctx context.Context, h *Handler, s *engineeringState, hidden projectaccess.Hidden) error {
	if err := p.collectPaths(ctx, s); err != nil {
		return err
	}
	items, err := s.findC4Components(ctx, p.catalog, "", 0, c4Lookup{})
	if err != nil {
		var e *engineeringError
		if !errors.As(err, &e) || e.status != 422 && e.status != 503 {
			return err
		}
		p.Uncertainties.Unmapped = append(p.Uncertainties.Unmapped, e.code)
	}
	byClause := map[string][]c4.Reference{}
	for _, item := range items {
		var path []string
		if item.PageSlug == p.Page {
			path = p.components[item.FQN]
		}
		for _, ref := range item.Clauses {
			id := uuidToString(ref.ID)
			if via := p.routes[id]; via != nil {
				if path == nil {
					path = append(slices.Clip(via), item.PageSlug+"#"+item.FQN)
				}
				byClause[id] = append(byClause[id], item.Reference)
				if scope := p.scopes[id]; scope != nil && len(item.Paths) > 0 {
					v := p.versions[id]
					if v.scope.Kind == "new_issues" || !v.pending && v.scope.Kind != "bound_issues" {
						scope.Components = append(scope.Components, item.PageSlug+"#"+item.FQN)
					}
				}
			}
		}
		if path != nil {
			p.AddImplementation(item.Component, path)
		}
	}
	var rows []*traceRow
	for _, c := range p.catalog.clauses {
		id := c.ID.String()
		if p.routes[id] != nil {
			rows = append(rows, &traceRow{ClauseID: id, Key: c.ClauseKey, Matrix: traceability.Matrix{Components: byClause[id]}})
		}
	}
	if len(rows) == 0 {
		if len(p.Uncertainties.Unregistered) == 0 {
			p.Uncertainties.Unregistered = append(p.Uncertainties.Unregistered, p.Page)
		}
		return nil
	}
	if err := h.loadTraces(ctx, s, rows, pgtype.UUID{}, hidden); err != nil {
		return err
	}
	return p.impactIssues(ctx, h, s, rows)
}

func (p *impactComparison) impactIssues(ctx context.Context, h *Handler, s *engineeringState, rows []*traceRow) error {
	active, err := issuestatus.ExpandCategories(ctx, h.issueStatusCatalog(), s.project.WorkspaceID, []string{issuestatus.CategoryUnstarted, issuestatus.CategoryStarted})
	if err != nil {
		return err
	}
	statuses := issuestatus.NewResolver(s.project.WorkspaceID)
	type issueKey struct {
		id      string
		history bool
	}
	positions := map[issueKey]int{}
	add := func(id, identifier, title, status string, historical bool, link traceability.ImpactLink) {
		group := &p.InFlight
		if historical || !slices.Contains(active, status) {
			group = &p.Historical
		}
		key := issueKey{id, group == &p.Historical}
		i, ok := positions[key]
		if !ok {
			i = len(*group)
			positions[key] = i
			*group = append(*group, traceability.ImpactIssue{ID: id, Identifier: identifier, Title: title, Status: status, Category: statuses.Category(ctx, h.issueStatusCatalog(), status)})
		}
		item := &(*group)[i]
		item.Links = append(item.Links, link)
	}
	for _, row := range rows {
		p.Uncertainties.Restricted += row.Restricted
		path := p.routes[row.ClauseID]
		if row.Current == traceability.Unregistered {
			p.Uncertainties.Unregistered = append(p.Uncertainties.Unregistered, path[len(path)-1])
		}
		for _, b := range row.Bindings {
			if v, ok := p.versions[row.ClauseID]; ok && v.applies(b) {
				p.scopes[row.ClauseID].Bindings[b.ID] = true
			}
			link := traceability.ImpactLink{Path: path, ClauseID: row.ClauseID, BindingID: b.ID, Relation: b.RelationKind, Origin: b.Origin,
				Target: b.Target.RevisionNumber, TargetID: b.Target.ID, Applicability: b.Current, Patches: b.Patches}
			if b.Basis != nil {
				link.Basis = b.Basis.RevisionNumber
			}
			add(b.IssueID, b.IssueIdentifier, b.IssueTitle, b.IssueStatus, b.Historical, link)
		}
		for _, v := range row.Sources {
			add(v.IssueID, v.IssueIdentifier, v.IssueTitle, v.IssueStatus, false, traceability.ImpactLink{Path: path, ClauseID: row.ClauseID, Origin: v.Origin, Target: v.RevisionNumber})
		}
	}
	return nil
}
