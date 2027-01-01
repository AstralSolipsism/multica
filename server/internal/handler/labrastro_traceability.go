package handler

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) RegisterLabrastroTraceabilityRoutes(r chi.Router) {
	r.Get("/api/projects/{id}/baseline/traceability", h.traceability)
}

// Page footers, the matrix and the reverse lookup share the live visibility
// check, including the delivery project of a subsequently moved issue.
func (s *engineeringState) traceAccess(r *http.Request) (projectaccess.Hidden, error) {
	hidden, err := issueBaselineHiddenProjects(r.Context(), r, s.q, s.project.WorkspaceID)
	if err == nil && !hidden.CanSeeProject(s.project.ID) {
		err = pgx.ErrNoRows
	}
	return hidden, err
}

func (s *engineeringState) traceBindings(ctx context.Context, clause, issue, page pgtype.UUID) ([]db.ListIssueBaselineClauseBindingsRow, error) {
	completed, err := issuestatus.ExpandCategories(ctx, s.q, s.project.WorkspaceID, []string{issuestatus.CategoryDone, issuestatus.CategoryClosed})
	if err != nil {
		return nil, err
	}
	return s.q.ListIssueBaselineClauseBindings(ctx, db.ListIssueBaselineClauseBindingsParams{
		WorkspaceID: s.project.WorkspaceID, TargetProjectID: s.project.ID, ClauseID: clause, IssueID: issue, PageID: page,
		IncludeCompleted: true, CompletedStatusKeys: completed,
	})
}

func (s *engineeringState) wikiRelatedIssues(r *http.Request, page pgtype.UUID, category func(string) string) ([]wikiRelatedIssue, int, error) {
	hidden, err := s.traceAccess(r)
	if err != nil {
		return nil, 0, err
	}
	sources, err := s.q.LabrastroBaselineRelatedIssues(r.Context(), db.LabrastroBaselineRelatedIssuesParams{
		WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, PageID: page,
	})
	if err != nil {
		return nil, 0, err
	}
	bindings, err := s.traceBindings(r.Context(), pgtype.UUID{}, pgtype.UUID{}, page)
	if err != nil {
		return nil, 0, err
	}
	items := make([]wikiRelatedIssue, 0, len(sources)+len(bindings))
	positions := map[pgtype.UUID]int{}
	add := func(id pgtype.UUID, number int32, title, status, origin string) {
		index, ok := positions[id]
		if !ok {
			index = len(items)
			positions[id] = index
			items = append(items, wikiRelatedIssue{ID: id.String(), number: number, Identifier: s.issuePrefix + "-" + strconv.Itoa(int(number)),
				Title: title, Status: status, StatusCategory: category(status)})
		}
		if !slices.Contains(items[index].Origins, origin) {
			items[index].Origins = append(items[index].Origins, origin)
		}
	}
	for _, row := range sources {
		if row.RevisionSource {
			add(row.ID, row.Number, row.Title, row.Status, "revision_source")
		}
		if row.Discussion {
			add(row.ID, row.Number, row.Title, row.Status, "discussion")
		}
	}
	restricted := 0
	for _, row := range bindings {
		if !bindingVisible(hidden, row) {
			restricted++
			continue
		}
		add(row.IssueID, row.IssueNumber, row.IssueTitle, row.IssueStatus, "clause_binding")
	}
	return items, restricted, nil
}

type traceRow struct {
	traceability.Matrix
	modelUnavailable bool
	states           []traceability.State
	ClauseID         string                            `json:"clause_id,omitempty"`
	Key              string                            `json:"clause_key"`
	Title            string                            `json:"title"`
	Bindings         []traceBinding                    `json:"bindings"`
	Sources          []issueBaselineRevisionSourceItem `json:"revision_sources"`
}

type traceBinding struct {
	basisSemantic, targetSemantic pgtype.UUID
	created                       pgtype.Timestamptz
	milestone                     string
	issueBaselineBindingItem
	traceability.Assessment
	Patches  []clauses.Patch   `json:"patches"`
	Verdicts []clauses.Verdict `json:"verdicts"`
	Receipts []traceReceipt    `json:"receipts"`
	Notes    []traceNote       `json:"notes"`
}

type traceReceipt struct {
	ID       string         `json:"id"`
	Step     string         `json:"workflow_step"`
	Snapshot string         `json:"snapshot_sha256"`
	Clause   clauses.Clause `json:"clause"`
	Omitted  bool           `json:"omitted"`
}

type traceNote struct {
	Column    string `json:"column"`
	CommentID string `json:"comment_id"`
	Reason    string `json:"reason"`
}

func (h *Handler) traceability(w http.ResponseWriter, r *http.Request) {
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	hidden, err := s.traceAccess(r)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	query := r.URL.Query()
	state := traceability.State(query.Get("state"))
	if state != "" && !state.Valid() {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	ctx := r.Context()
	var issue pgtype.UUID
	if query.Has("issue") {
		issue, ok = parseUUIDOrBadRequest(w, query.Get("issue"), "issue")
		if !ok {
			return
		}
		row, err := s.q.GetIssueInWorkspaceWithoutDescription(ctx, db.GetIssueInWorkspaceWithoutDescriptionParams{WorkspaceID: s.project.WorkspaceID, ID: issue})
		if errors.Is(err, pgx.ErrNoRows) || err == nil && !hidden.CanSeeProject(row.ProjectID) {
			writeError(w, http.StatusNotFound, "issue not found")
			return
		}
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	key, component := query.Get("clause"), query.Get("component")
	if component != "" && !s.config.Enabled {
		writeEngineeringError(w, s.wikiRequireEnabled())
		return
	}
	rows, err := s.traceRows(ctx, key, component)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if len(rows) > 0 {
		if err = h.loadTraces(ctx, s, rows, issue, hidden); err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	items := []*traceRow{}
	restricted := 0
	for _, row := range rows {
		if issue.Valid && len(row.Bindings) == 0 && len(row.Sources) == 0 {
			restricted += row.Restricted
			continue
		}
		if state != "" && row.Current != state {
			continue
		}
		restricted += row.Restricted
		items = append(items, row)
	}
	writeJSON(w, 200, map[string]any{"items": items, "restricted_cross_project_count": restricted})
}

// Trace and preview must reach the owner of a gap even when its clause
// declaration is missing or ambiguous. Keep these diagnostic links out of
// declared ownership, PR history and review scope.
func (s *engineeringState) findC4Components(ctx context.Context, catalog c4Catalog, page string, revision int32, q c4Lookup) ([]c4ComponentItem, error) {
	items, err := s.lookupC4Components(ctx, catalog, page, revision, q)
	for i := range items {
		item := &items[i]
		for _, b := range item.TestBindings {
			if b.Reason == "" || b.ClauseID == "" {
				continue
			}
			ref := catalog.refs[b.ClauseID]
			if !slices.ContainsFunc(item.Clauses, ref.matches) {
				item.Clauses = append(item.Clauses, ref)
			}
		}
	}
	return items, err
}

func (s *engineeringState) traceRows(ctx context.Context, key, component string) ([]*traceRow, error) {
	catalog, err := s.c4Catalog(ctx)
	if err != nil {
		return nil, err
	}
	lookup := c4Lookup{}
	if component != "" {
		lookup = c4Lookup{kind: "component", value: component}
	}
	var components []c4ComponentItem
	if s.config.Enabled {
		components, err = s.findC4Components(ctx, catalog, "", 0, lookup)
	}
	// An incomplete Wiki model cannot prove coverage, but the underlying
	// clause and its delivery history remain readable.
	var modelErr *engineeringError
	unavailable := !s.config.Enabled || errors.As(err, &modelErr) && (modelErr.status == 422 || modelErr.status == 503)
	if err != nil && (component != "" || !unavailable) {
		return nil, err
	}
	byClause := map[pgtype.UUID][]c4.Reference{}
	for _, item := range components {
		for _, ref := range item.Clauses {
			if ref.ID.Valid {
				byClause[ref.ID] = append(byClause[ref.ID], item.Reference)
			}
		}
	}
	rows := []*traceRow{}
	add := func(id, key, title string, refs []c4.Reference) {
		row := &traceRow{ClauseID: id, Key: key, Title: title, Bindings: []traceBinding{}, Sources: []issueBaselineRevisionSourceItem{}}
		row.modelUnavailable = unavailable
		row.Components = append([]c4.Reference{}, refs...)
		row.History = []traceability.Verification{}
		rows = append(rows, row)
	}
	targets := catalog.refs[key].targets()
	for _, c := range catalog.clauses {
		if key != "" && key != c.ClauseKey && !slices.Contains(targets, c.ID) {
			continue
		}
		if component != "" && len(byClause[c.ID]) == 0 {
			continue
		}
		add(c.ID.String(), c.ClauseKey, c.Title, byClause[c.ID])
	}
	if component != "" && key == "" && len(rows) == 0 {
		for _, item := range components {
			add("", item.FQN, item.Title, []c4.Reference{item.Reference})
		}
	}
	return rows, nil
}

func (h *Handler) loadTraces(ctx context.Context, s *engineeringState, rows []*traceRow, issue pgtype.UUID, hidden projectaccess.Hidden) error {
	byID := map[pgtype.UUID]*traceRow{}
	for _, row := range rows {
		if row.ClauseID != "" {
			byID[parseUUID(row.ClauseID)] = row
		}
	}
	var clause pgtype.UUID
	if len(rows) == 1 && rows[0].ClauseID != "" {
		clause = parseUUID(rows[0].ClauseID)
	}
	bindings, err := s.traceBindings(ctx, clause, issue, pgtype.UUID{})
	if err != nil {
		return err
	}
	sources, err := s.q.ListIssueBaselineRevisionSources(ctx, db.ListIssueBaselineRevisionSourcesParams{
		WorkspaceID: s.project.WorkspaceID, TargetProjectID: s.project.ID, IssueID: issue, ClauseID: clause, GroupByClause: true, IncludeCompleted: true,
	})
	if err != nil {
		return err
	}
	for _, v := range sources {
		row := byID[v.ClauseID]
		if row == nil {
			continue
		}
		if !hidden.CanSeeProject(v.IssueProjectID) {
			row.Restricted++
			continue
		}
		row.Sources = append(row.Sources, issueBaselineRevisionSourceResponse(v, s.issuePrefix))
	}
	issues := map[pgtype.UUID]*traceIssue{}
	statuses := issuestatus.NewResolver(s.project.WorkspaceID)
	visible := bindings[:0]
	for _, b := range bindings {
		row := byID[b.ClauseID]
		if row == nil {
			continue
		}
		if !bindingVisible(hidden, b) {
			row.Restricted++
			continue
		}
		visible = append(visible, b)
		if issues[b.IssueID] == nil {
			category := statuses.Category(ctx, h.issueStatusCatalog(), b.IssueStatus)
			// A completed delivery stays read-only. Its original project still
			// owns its reviews and boundary checks after the issue is moved.
			issues[b.IssueID] = &traceIssue{category: category, bindingProject: b.IssueProjectID, verdictContext: verdictContext{
				issue:  db.Issue{ID: b.IssueID, ProjectID: b.IssueProjectID, WorkspaceID: b.WorkspaceID, Status: b.IssueStatus, CreatedAt: b.IssueCreatedAt},
				active: b.EngineeringEnabled && (!b.Historical || category == issuestatus.CategoryDone),
			}}
		}
	}
	if len(issues) > 0 {
		if err = s.loadTraceEvidence(ctx, hidden, issues); err != nil {
			return err
		}
	}
	for _, b := range visible {
		row, t := byID[b.ClauseID], issues[b.IssueID]
		item := issueBaselineBindingResponse(b, s.issuePrefix, t.category)
		if err := row.addBinding(b, t, item); err != nil {
			return err
		}
	}
	for _, row := range rows {
		if len(row.states) == 0 && len(row.History) > 0 {
			row.states = append(row.states, traceability.NeedsConfirmation)
		}
		row.Classify(row.states)
		// Assess boundary declarations before narrowing the display entries.
		for i := range row.Components {
			c := &row.Components[i]
			c.Component = projectTests(c.Component, row.ClauseID)
		}
	}
	return nil
}

// Keep a component's own boundary tests on a direct component lookup.
// A clause path shows only its bindings, including gaps with no runnable test.
func projectTests(c c4.Component, clause string) c4.Component {
	if len(c.TestBindings) == 0 || clause == "" {
		return c
	}
	var bindings []c4.TestBinding
	tests := []string{}
	for _, b := range c.TestBindings {
		if b.ClauseID != clause {
			continue
		}
		bindings = append(bindings, b)
		if b.Reason == "" {
			tests = append(tests, b.Test)
		}
	}
	if len(bindings) > 0 {
		c.Tests = tests
	}
	c.TestBindings = bindings
	return c
}

// The comparison knows which clause routes reached this implementation.
// Give the preview renderer a separate projection for each such route.
func (p *impactComparison) AddImplementation(c c4.Component, path []string) {
	if c.PageSlug == p.Page && p.components[c.FQN] != nil {
		p.ImpactPreviewResult.AddImplementation(c, path)
		return
	}
	seen := map[string]bool{}
	for _, b := range c.TestBindings {
		via := p.routes[b.ClauseID]
		if via == nil || seen[b.ClauseID] {
			continue
		}
		seen[b.ClauseID] = true
		route := append(slices.Clip(via), c.PageSlug+"#"+c.FQN)
		p.ImpactPreviewResult.AddImplementation(projectTests(c, b.ClauseID), route)
	}
	if len(seen) == 0 {
		p.ImpactPreviewResult.AddImplementation(c, path)
	}
}

func (row *traceRow) addBinding(b db.ListIssueBaselineClauseBindingsRow, t *traceIssue, item issueBaselineBindingItem) error {
	binding := t.binding(item)
	binding.basisSemantic, binding.targetSemantic = b.BasisSemanticID, b.TargetSemanticID
	binding.created, binding.milestone = b.IssueCreatedAt, b.Milestone
	current := !b.Historical || t.category == issuestatus.CategoryDone && b.EngineeringEnabled && b.TargetMatchesEffective
	applicable, err := clauses.TargetApplies(b.TargetVersionState, b.AppliesToScope, b.IssueID, b.Milestone, b.IssueCreatedAt.Time, b.ApprovedAt.Time)
	if err != nil {
		return err
	}
	applicable = applicable && (b.TargetMatchesEffective || !b.Historical && b.TargetVersionState == "approved_pending")
	if !applicable {
		for i, v := range binding.Verdicts {
			if v.Validity == "valid" {
				binding.Verdicts[i].Validity = "stale_contract"
			}
		}
	}
	if t.restricted > 0 && !slices.ContainsFunc(row.Bindings, func(other traceBinding) bool { return other.IssueID == item.IssueID }) {
		row.Restricted += t.restricted
	}
	binding.Assessment = row.Assess(item.IssueID, current && applicable && !row.modelUnavailable && t.restricted == 0, binding.Patches, binding.Verdicts)
	row.Bindings = append(row.Bindings, binding)
	if current {
		row.states = append(row.states, binding.Current)
	}
	return nil
}

type traceIssue struct {
	verdictContext
	bindingProject pgtype.UUID

	category   string
	patches    []clauses.Patch
	tests      clauses.TestScope
	checks     map[pgtype.UUID][]clauses.CheckRun
	restricted int
	verdicts   []clauses.Verdict
	receipts   []traceReceipt
	notes      map[string][]traceNote
}

// Read only timelines reached through authorized bindings. Resolve each
// issue once even when several clauses or relations share its evidence.
func (s *engineeringState) loadTraceEvidence(ctx context.Context, hidden projectaccess.Hidden, issues map[pgtype.UUID]*traceIssue) error {
	ws := s.project.WorkspaceID
	ids := make([]pgtype.UUID, 0, len(issues))
	projects := make([]pgtype.UUID, 0, len(issues))
	for id, t := range issues {
		ids = append(ids, id)
		projects = append(projects, t.issue.ProjectID)
	}
	patches, err := s.q.ListReviewPatches(ctx, db.ListReviewPatchesParams{WorkspaceID: ws, IssueIds: ids, ProjectIds: projects})
	if err != nil {
		return err
	}
	byIssue := map[pgtype.UUID][]db.ListReviewPatchesRow{}
	for _, p := range patches {
		byIssue[p.IssueID] = append(byIssue[p.IssueID], p)
	}
	verdicts, err := s.q.ListReviewVerdicts(ctx, db.ListReviewVerdictsParams{WorkspaceID: ws, IssueIds: ids})
	if err != nil {
		return err
	}
	reviews := map[pgtype.UUID][]db.ListReviewVerdictsRow{}
	for _, v := range verdicts {
		id := v.IssueReviewVerdict.IssueID
		reviews[id] = append(reviews[id], v)
	}
	if err := s.loadTraceContracts(ctx, hidden, issues, ids); err != nil {
		return err
	}
	for _, t := range issues {
		t.contract.Digest = clauses.SnapshotDigest(t.contract.Clauses)
	}
	if err := s.loadTracePatches(ctx, issues, byIssue); err != nil {
		return err
	}
	var reviewProjects []pgtype.UUID
	for id := range reviews {
		if t := issues[id]; t.active {
			reviewProjects = append(reviewProjects, t.issue.ProjectID)
		}
	}
	workflows, err := loadReviewWorkflows(ctx, s.q, ws, reviewProjects...)
	if err != nil {
		return err
	}
	refs := reviewReferences{}
	for id, t := range issues {
		if len(reviews[id]) == 0 {
			continue
		}
		t.workflow = workflows[t.issue.ProjectID]
		list, err := t.assessVerdicts(ctx, s.q, hidden, reviews[id], byIssue[id], nil)
		if err != nil {
			return err
		}
		t.restricted = list.Restricted
		refs.collect(list.Items)
		// Rechecks follow the PR across binding changes. Keep their original
		// clause history separate from the current decision for each request.
		var rechecks []clauses.Verdict
		for _, v := range list.Items {
			decision := v.decision()
			if v.Latest && decision.IsRecheck() {
				rechecks = append(rechecks, decision)
			}
			for _, c := range v.ClauseVersions {
				if c.TargetProjectID != s.project.ID.String() {
					continue
				}
				decision.Clause = c
				t.verdicts = append(t.verdicts, decision)
			}
		}
		for i, patch := range t.patches {
			t.patches[i].Rechecks = clauses.LatestReviews(patch.ID, rechecks).Rechecks
		}
	}
	receipts, err := s.q.ListTraceabilityReceipts(ctx, db.ListTraceabilityReceiptsParams{WorkspaceID: ws, IssueIds: ids, HiddenProjectIds: hidden.IDs()})
	if err != nil {
		return err
	}
	for _, r := range receipts {
		t := issues[r.IssueID]
		for i, raw := range [][]byte{r.AssembledClauses, r.OmittedClauses} {
			var items []clauses.Clause
			if err = json.Unmarshal(raw, &items); err != nil {
				return err
			}
			for _, c := range items {
				if c.TargetProjectID == s.project.ID.String() {
					t.receipts = append(t.receipts, traceReceipt{r.ID.String(), r.WorkflowStep, r.SnapshotSha256, c, i == 1})
				}
			}
		}
	}
	evidence, err := refs.resolve(ctx, s.q, ws, ids)
	if err != nil {
		return err
	}
	for _, e := range evidence {
		if e.Note != "" {
			issues[e.IssueID].addNote(e)
		}
	}
	return nil
}

func (s *engineeringState) loadTraceContracts(ctx context.Context, hidden projectaccess.Hidden, issues map[pgtype.UUID]*traceIssue, ids []pgtype.UUID) error {
	targets, err := s.q.ListTraceabilityContractTargets(ctx, db.ListTraceabilityContractTargetsParams{WorkspaceID: s.project.WorkspaceID, IssueIds: ids})
	if err != nil {
		return err
	}
	for _, b := range targets {
		t := issues[b.IssueID]
		if !b.EngineeringEnabled || !hidden.CanSeeProject(b.TargetProjectID) || b.IssueProjectID != t.issue.ProjectID {
			t.active = false
			continue
		}
		// Keep the complete set of delivered pins in a finished issue's digest.
		// addBinding still checks each clause against its own current target.
		if t.active && t.category != issuestatus.CategoryDone {
			applies, err := clauses.TargetApplies(b.VersionState, b.AppliesToScope, b.IssueID, b.Milestone, t.issue.CreatedAt.Time, b.ApprovedAt.Time)
			if err != nil {
				return err
			}
			if !applies {
				t.contract.Incomplete = true
				continue
			}
		}
		t.contract.Clauses = append(t.contract.Clauses, clauses.Clause{
			TargetProjectID: b.TargetProjectID.String(), ClauseID: b.ClauseID.String(), RelationKind: b.RelationKind,
			TargetClauseVersionID: b.TargetClauseVersionID.String(), SemanticVersionID: b.SemanticVersionID.String(), BasisSemanticID: uuidToString(b.BasisSemanticID),
		})
	}
	return nil
}

type traceBoundaryProject struct {
	effective map[string]boundaryVersion
	models    boundaryModels
	refs      map[string]c4Clause
	tests     map[pgtype.UUID]testsByClause
}

// Only authorized deliveries with linked PRs need a boundary model. Use the
// original delivery project even if the issue has since moved.
func (s *engineeringState) loadTracePatches(ctx context.Context, issues map[pgtype.UUID]*traceIssue, patches map[pgtype.UUID][]db.ListReviewPatchesRow) error {
	if err := s.loadTestChecks(ctx, issues, patches); err != nil {
		return err
	}
	return s.loadTraceModels(ctx, issues, patches)
}

func (s *engineeringState) loadTraceModels(ctx context.Context, issues map[pgtype.UUID]*traceIssue, patches map[pgtype.UUID][]db.ListReviewPatchesRow) error {
	params := db.ListTraceabilityBoundaryClauseVersionsParams{WorkspaceID: s.project.WorkspaceID}
	projects := map[pgtype.UUID]*traceBoundaryProject{}
	legacy := legacyBoundaryModels{}
	type selection struct{ issue, project pgtype.UUID }
	versions := map[selection]*boundaryVersions{}
	add := func(id, project pgtype.UUID) {
		key := selection{id, project}
		if versions[key] != nil {
			return
		}
		params.IssueIds = append(params.IssueIds, id)
		params.ProjectIds = append(params.ProjectIds, project)
		params.DeliveryIds = append(params.DeliveryIds, issues[id].bindingProject)
		if projects[project] == nil {
			projects[project] = &traceBoundaryProject{effective: map[string]boundaryVersion{}}
		}
		versions[key] = &boundaryVersions{effective: projects[project].effective}
	}
	for id, t := range issues {
		project := t.issue.ProjectID
		if !t.active || len(patches[id]) == 0 || !project.Valid {
			t.setPatches(ctx, legacy, patches[id], db.BoundaryWikiRevisionsRow{}, false)
			continue
		}
		add(id, project)
		for _, c := range t.tests {
			target := parseUUID(c.Project)
			add(id, target)
			if projects[target].refs == nil {
				projects[target].refs = map[string]c4Clause{}
			}
		}
	}
	if len(params.IssueIds) == 0 {
		return nil
	}
	rows, err := s.q.ListTraceabilityBoundaryClauseVersions(ctx, params)
	if err != nil {
		return err
	}
	revisions := map[pgtype.UUID]bool{}
	for _, v := range rows {
		project := projects[v.ProjectID]
		if project.refs != nil {
			indexC4Clause(project.refs, v.Slug, db.ProjectBaselineClause{ID: v.ClauseID, ClauseKind: v.ClauseKind, PageID: v.PageID, ClauseKey: v.ClauseKey})
		}
		project.effective[v.ClauseKey] = boundaryVersion{revision: v.Effective, hash: v.EffectiveHash.String}
		if v.Effective.Valid {
			revisions[v.Effective] = true
		}
		if !v.Target.Valid {
			continue
		}
		pins := versions[selection{v.IssueID, v.ProjectID}]
		if err := pins.bind(issues[v.IssueID].issue, db.BoundaryClauseVersionsRow{
			ClauseKey: v.ClauseKey, Effective: v.Effective, Target: v.Target, TargetHash: v.TargetHash,
			AppliesToScope: v.AppliesToScope, ApprovedAt: v.ApprovedAt, Milestone: v.Milestone,
		}); err != nil {
			return err
		}
		if target := pins.targets[v.ClauseKey]; target.bound {
			revisions[target.revision] = true
		}
	}
	wiki, err := s.q.ListTraceabilityBoundaryWikiRevisions(ctx, db.ListTraceabilityBoundaryWikiRevisionsParams{
		WorkspaceID: params.WorkspaceID, ProjectIds: slices.Collect(maps.Keys(projects)), Versions: slices.Collect(maps.Keys(revisions)),
	})
	if err != nil {
		return err
	}
	for _, row := range wiki {
		projects[row.ProjectBaselinePage.ProjectID].models.add(db.BoundaryWikiRevisionsRow(row), false)
	}
	// The delivery project initializes the patches first. Keep the remaining
	// projects in contract order so repeated checks produce the same evidence.
	for i, id := range params.IssueIds {
		projectID := params.ProjectIds[i]
		t, project := issues[id], projects[projectID]
		selected, err := versions[selection{id, projectID}].selectRevision(project.models, false)
		var unavailable *engineeringError
		if err != nil && !errors.As(err, &unavailable) {
			return err
		}
		target := projectID.String()
		if projectID == t.issue.ProjectID {
			t.setPatches(ctx, legacy, patches[id], selected, unavailable != nil)
			// A delivery or move destination can supply only the boundary model.
			if !slices.ContainsFunc(t.tests, func(c clauses.TestClause) bool { return c.Project == target }) {
				continue
			}
		}
		if unavailable == nil && !selected.ProjectBaselineRevision.ID.Valid {
			continue
		}
		var tests testsByClause
		if unavailable == nil {
			tests, err = project.modelTests(ctx, selected)
			if err != nil {
				return err
			}
		}
		tests.apply(target, t.tests)
		if unowned := tests[""]; unowned != nil {
			for i := range t.patches {
				p := &t.patches[i]
				p.TestEvidence = append(p.TestEvidence, unowned.Gaps...)
			}
		}
	}
	return nil
}

func (t *traceIssue) setPatches(ctx context.Context, legacy legacyBoundaryModels, rows []db.ListReviewPatchesRow, selected db.BoundaryWikiRevisionsRow, unavailable bool) {
	model := selected.ProjectBaselineRevision.ID
	t.patches = make([]clauses.Patch, 0, len(rows))
	for _, p := range rows {
		patch := clauses.Patch{
			Workspace: t.issue.WorkspaceID.String(), Project: t.bindingProject.String(), Issue: t.issue.ID.String(), Kind: p.Kind,
			Digest: t.contract.Digest, Tests: t.tests, Checks: t.checks[p.ID],
			ID: p.ID.String(), Number: p.PrNumber, URL: p.HtmlUrl, State: p.State, Head: p.HeadSha, Base: p.BaseSha,
			Boundary: p.BoundaryStatus, ModelRevision: p.C4RevisionNumber}
		if p.CheckID.Valid {
			patch.CheckID = p.CheckID.String()
			patch.StaleModel = unavailable || p.C4RevisionID != model
			patch.BoundaryScope = savedBoundaryScope(p.BoundaryScope)
			if !legacy.matches(ctx, selected, p.C4RevisionID, patch.BoundaryScope, boundaryRepository(p.InstanceUrl, p.RepoOwner, p.RepoName)) {
				patch.Boundary = "stale_patch"
			}
		} else if !unavailable && !model.Valid && t.issue.ProjectID.Valid {
			patch.Boundary = "no_model"
		}
		t.patches = append(t.patches, patch)
	}
}

// Notes are ordinary non-triggering issue comments. An exact binding and
// target version scope the annotation. No note participates in assessment.
func (t *traceIssue) addNote(e db.ListTraceabilityEvidenceRow) {
	header, reason, _ := strings.Cut(e.Note, "\n")
	fields := strings.Fields(header)
	reason = strings.TrimSpace(reason)
	if len(fields) != 5 || reason == "" || !slices.Contains([]string{"implementation", "tests", "review", "qa"}, fields[2]) {
		return
	}
	if t.notes == nil {
		t.notes = map[string][]traceNote{}
	}
	key := fields[3] + " " + fields[4]
	t.notes[key] = append(t.notes[key], traceNote{fields[2], e.ID.String(), reason})
}

func (t *traceIssue) binding(item issueBaselineBindingItem) traceBinding {
	b := traceBinding{issueBaselineBindingItem: item, Patches: slices.Clone(t.patches), Verdicts: []clauses.Verdict{}, Receipts: []traceReceipt{},
		Notes: append([]traceNote{}, t.notes[item.ID+" "+item.Target.ID]...)}
	for i := range b.Patches {
		b.Patches[i].ClauseID = item.ClauseID
		b.Patches[i].TestEvidence = []clauses.TestEvidence{}
	}
	for _, v := range t.verdicts {
		if v.Clause.ClauseID == item.ClauseID && v.Clause.RelationKind == item.RelationKind {
			b.Verdicts = append(b.Verdicts, v)
		}
	}
	for _, r := range t.receipts {
		if r.Clause.ClauseID == item.ClauseID && r.Clause.RelationKind == item.RelationKind {
			b.Receipts = append(b.Receipts, r)
		}
	}
	return b
}
