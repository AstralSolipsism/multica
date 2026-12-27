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
	Patches  []traceability.Patch   `json:"patches"`
	Verdicts []traceability.Verdict `json:"verdicts"`
	Receipts []traceReceipt         `json:"receipts"`
	Notes    []traceNote            `json:"notes"`
}

type traceReceipt struct {
	ID       string              `json:"id"`
	Step     string              `json:"workflow_step"`
	Snapshot string              `json:"snapshot_sha256"`
	Clause   traceability.Clause `json:"clause"`
	Omitted  bool                `json:"omitted"`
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

func (s *engineeringState) traceRows(ctx context.Context, key, component string) ([]*traceRow, error) {
	catalog, err := s.c4Catalog(ctx)
	if err != nil {
		return nil, err
	}
	lookup := c4Lookup{}
	if component != "" {
		lookup = c4Lookup{kind: "component", value: component}
	}
	components, err := s.findC4Components(ctx, catalog, "", 0, lookup)
	// An incomplete Wiki model cannot prove coverage, but the underlying
	// clause and its delivery history remain readable.
	var modelErr *engineeringError
	unavailable := errors.As(err, &modelErr) && (modelErr.status == 422 || modelErr.status == 503)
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
	for _, c := range catalog.clauses {
		if key != "" && key != c.ClauseKey && catalog.refs[key].ID != c.ID {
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
			issues[b.IssueID] = &traceIssue{category: category, verdictContext: verdictContext{
				issue:  db.Issue{ID: b.IssueID, ProjectID: b.IssueProjectID, WorkspaceID: b.WorkspaceID, Status: b.IssueStatus, CreatedAt: b.IssueCreatedAt},
				active: !b.Historical || category == issuestatus.CategoryDone,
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
	}
	return nil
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
	category   string
	patches    []traceability.Patch
	restricted int
	verdicts   []traceability.Verdict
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
	if err := s.loadTracePatches(ctx, issues, byIssue); err != nil {
		return err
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
	if len(reviews) > 0 {
		if err := s.loadTraceContracts(ctx, hidden, issues, slices.Collect(maps.Keys(reviews))); err != nil {
			return err
		}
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
		t.contract.Digest = traceability.SnapshotDigest(t.contract.Clauses)
		list, err := t.assessVerdicts(ctx, s.q, hidden, reviews[id], byIssue[id], nil)
		if err != nil {
			return err
		}
		t.restricted = list.Restricted
		refs.collect(list.Items)
		for _, v := range list.Items {
			for _, c := range v.ClauseVersions {
				if c.TargetProjectID != s.project.ID.String() {
					continue
				}
				t.verdicts = append(t.verdicts, traceability.Verdict{ID: v.ID.String(), PR: v.PullRequestID.String(), Head: v.HeadSha, Base: v.BaseSha,
					Reviewer: traceability.Reviewer{ActorType: v.ActorType, ActorID: v.ActorID.String()}, SourceMismatch: v.SourceMismatch,
					Stage: v.StageKind, Outcome: v.Verdict, Validity: v.Validity, Latest: v.Latest, Summary: v.Summary,
					CreatedAt: v.CreatedAt.Time, Clause: c, Evidence: v.EvidenceRefs})
			}
		}
	}
	receipts, err := s.q.ListTraceabilityReceipts(ctx, db.ListTraceabilityReceiptsParams{WorkspaceID: ws, IssueIds: ids, HiddenProjectIds: hidden.IDs()})
	if err != nil {
		return err
	}
	for _, r := range receipts {
		t := issues[r.IssueID]
		for i, raw := range [][]byte{r.AssembledClauses, r.OmittedClauses} {
			var items []traceability.Clause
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
		t.contract.Clauses = append(t.contract.Clauses, traceability.Clause{
			TargetProjectID: b.TargetProjectID.String(), ClauseID: b.ClauseID.String(), RelationKind: b.RelationKind,
			SemanticVersionID: b.SemanticVersionID.String(), BasisSemanticID: uuidToString(b.BasisSemanticID),
		})
	}
	return nil
}

type traceBoundaryProject struct {
	effective map[string]boundaryVersion
	models    boundaryModels
}

// Only authorized deliveries with linked PRs need a boundary model. Use the
// original delivery project even if the issue has since moved.
func (s *engineeringState) loadTracePatches(ctx context.Context, issues map[pgtype.UUID]*traceIssue, patches map[pgtype.UUID][]db.ListReviewPatchesRow) error {
	params := db.ListTraceabilityBoundaryClauseVersionsParams{WorkspaceID: s.project.WorkspaceID}
	projects := map[pgtype.UUID]*traceBoundaryProject{}
	versions := map[pgtype.UUID]*boundaryVersions{}
	for id, t := range issues {
		project := t.issue.ProjectID
		if len(patches[id]) == 0 || !project.Valid {
			t.setPatches(patches[id], pgtype.UUID{}, false)
			continue
		}
		params.IssueIds = append(params.IssueIds, id)
		params.ProjectIds = append(params.ProjectIds, project)
		if projects[project] == nil {
			projects[project] = &traceBoundaryProject{effective: map[string]boundaryVersion{}}
		}
		versions[id] = &boundaryVersions{effective: projects[project].effective}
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
		projects[v.ProjectID].effective[v.ClauseKey] = boundaryVersion{revision: v.Effective, hash: v.EffectiveHash.String}
		if v.Effective.Valid {
			revisions[v.Effective] = true
		}
		if !v.Target.Valid {
			continue
		}
		pins := versions[v.IssueID]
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
	for id, pins := range versions {
		t := issues[id]
		selected, err := pins.selectRevision(projects[t.issue.ProjectID].models, false)
		var unavailable *engineeringError
		if err != nil && !errors.As(err, &unavailable) {
			return err
		}
		t.setPatches(patches[id], selected.ProjectBaselineRevision.ID, unavailable != nil)
	}
	return nil
}

func (t *traceIssue) setPatches(rows []db.ListReviewPatchesRow, model pgtype.UUID, unavailable bool) {
	t.patches = make([]traceability.Patch, 0, len(rows))
	for _, p := range rows {
		patch := traceability.Patch{ID: p.ID.String(), Number: p.PrNumber, URL: p.HtmlUrl, State: p.State, Head: p.HeadSha, Base: p.BaseSha,
			Boundary: p.BoundaryStatus, ModelRevision: p.C4RevisionNumber}
		if p.CheckID.Valid {
			patch.CheckID = p.CheckID.String()
			patch.StaleModel = unavailable || p.C4RevisionID != model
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
	b := traceBinding{issueBaselineBindingItem: item, Patches: t.patches, Verdicts: []traceability.Verdict{}, Receipts: []traceReceipt{},
		Notes: append([]traceNote{}, t.notes[item.ID+" "+item.Target.ID]...)}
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
