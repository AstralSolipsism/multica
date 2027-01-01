package handler

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/boundaries"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) RegisterLabrastroPRBoundaryCheckRoutes(r chi.Router) {
	r.Get("/boundary-checks", h.prBoundaryChecks)
	r.Post("/boundary-checks", h.prBoundaryChecks)
	r.Post("/boundary-checks/inputs", h.boundaryInputs)
}

type boundaryRequest struct {
	kind       string
	repository string
	PR         pgtype.UUID       `json:"pull_request_id"`
	Head       string            `json:"head_sha"`
	Base       string            `json:"base_sha"`
	Revision   string            `json:"c4_revision_id"`
	Patch      string            `json:"patch_text"`
	Files      []boundaries.File `json:"changed_files"`
}

type boundaryResponse struct {
	db.IssuePrBoundaryCheck
	Scope          *clauses.BoundaryScope `json:"boundary_scope,omitempty"`
	Findings       json.RawMessage        `json:"findings"`
	StalePatch     bool                   `json:"stale_patch"`
	StaleModel     bool                   `json:"stale_model"`
	Number         int32                  `json:"pr_number,omitempty"`
	MissingBasis   string                 `json:"missing_basis,omitempty"`
	RecoveryAction string                 `json:"recovery_action,omitempty"`
	Candidates     []bindingCandidate     `json:"binding_candidates"`
	Additional     []boundaryResponse     `json:"additional_reports,omitempty"`
}

// Only the mirrored target and its connected instance are authoritative.
// Preserve deployment subpaths and nested namespaces on self-hosted forges.
func boundaryRepository(instance, owner, name string) string {
	u, err := url.Parse(instance)
	if err != nil || u.Host == "" || owner == "" || name == "" {
		return ""
	}
	id := strings.ToLower(u.Host) + strings.TrimSuffix(u.Path, "/") + "/" + owner + "/" + name
	if !c4.ValidRepository(id) {
		return ""
	}
	return id
}

func savedBoundaryScope(raw []byte) *clauses.BoundaryScope {
	if len(raw) == 0 {
		return nil
	}
	var scope clauses.BoundaryScope
	if json.Unmarshal(raw, &scope) != nil {
		return nil
	}
	return &scope
}

// A rolling upgrade may leave reports without a scope on a revision that
// already declares one. Compile each such revision at most once per batch.
type legacyBoundaryModels map[pgtype.UUID]bool

func (legacy legacyBoundaryModels) matches(ctx context.Context, row db.BoundaryWikiRevisionsRow, revision pgtype.UUID, scope *clauses.BoundaryScope, repository string) bool {
	if scope != nil {
		return c4.RepositoryKey(scope.Repository) == c4.RepositoryKey(repository)
	}
	if !revision.Valid || revision != row.ProjectBaselineRevision.ID {
		// A different revision is already stale_model. Its declarations
		// cannot tell us whether the previous comparison changed.
		return true
	}
	if ok, found := legacy[revision]; found {
		return ok
	}
	model, err := wikiC4Model(ctx, row.ProjectBaselinePage, row.ProjectBaselineRevision)
	if err != nil {
		return false
	}
	return legacy.record(model, revision)
}

func (legacy legacyBoundaryModels) record(model c4.C4CanvasModel, revision pgtype.UUID) bool {
	rules, err := model.BoundaryRules()
	legacy[revision] = err == nil && len(model.Diagnostics) == 0 && !rules.Declared()
	return legacy[revision]
}

type boundaryVersion struct {
	revision pgtype.UUID
	hash     string
	bound    bool
}

// The matrix shares the effective versions of a project. Only bindings
// applicable to this issue can override them.
type boundaryVersions struct {
	effective map[string]boundaryVersion
	targets   map[string]boundaryVersion
}

func loadBoundaryVersions(ctx context.Context, q *db.Queries, issue db.Issue) (boundaryVersions, error) {
	versions := boundaryVersions{effective: map[string]boundaryVersion{}}
	rows, err := q.BoundaryClauseVersions(ctx, db.BoundaryClauseVersionsParams{WorkspaceID: issue.WorkspaceID, ProjectID: issue.ProjectID, IssueID: issue.ID})
	if err != nil {
		return versions, err
	}
	for _, v := range rows {
		versions.effective[v.ClauseKey] = boundaryVersion{revision: v.Effective, hash: v.EffectiveHash.String}
		if err := versions.bind(issue, v); err != nil {
			return versions, err
		}
	}
	return versions, nil
}

// Several relations can bind the same clause. An applicable pending
// target takes precedence over an effective binding.
func (versions *boundaryVersions) bind(issue db.Issue, v db.BoundaryClauseVersionsRow) error {
	if !v.Target.Valid || v.Target == v.Effective && versions.targets[v.ClauseKey].bound {
		return nil
	}
	if v.Target != v.Effective {
		var scope clauses.Scope
		if err := json.Unmarshal(v.AppliesToScope, &scope); err != nil {
			return err
		}
		if !scope.Applies(issue.ID, v.Milestone, issue.CreatedAt.Time, v.ApprovedAt.Time) {
			return nil
		}
	}
	if versions.targets == nil {
		versions.targets = map[string]boundaryVersion{}
	}
	versions.targets[v.ClauseKey] = boundaryVersion{v.Target, v.TargetHash.String, true}
	return nil
}

func (versions boundaryVersions) get(key string) (boundaryVersion, bool) {
	if v, ok := versions.targets[key]; ok {
		return v, true
	}
	v, ok := versions.effective[key]
	return v, ok
}

// A draft rename changes the live key of an implicit heading. Match its
// original content only within the same page, preserving explicit identities.
func (versions boundaryVersions) lookup(page string, part clauses.Section) (boundaryVersion, bool) {
	if v, ok := versions.get(part.Key); ok || part.Explicit {
		return v, ok
	}
	for key := range versions.effective {
		v, _ := versions.get(key)
		if v.hash == part.Hash && strings.HasPrefix(key, page+"#") {
			return v, true
		}
	}
	return boundaryVersion{}, false
}

// Multiple fences share one model. A snapshot must match every model
// section and belong to at least one of their selected versions.
func (versions boundaryVersions) match(p db.ProjectBaselinePage, rev db.ProjectBaselineRevision, sections []clauses.Section) (eligible, pinned bool) {
	var tracked, ownsRevision bool
	page := p.ID.String()
	for _, part := range sections {
		v, ok := versions.lookup(page, part)
		if !ok {
			continue
		}
		if v.hash != part.Hash {
			return false, false
		}
		tracked = true
		ownsRevision = ownsRevision || rev.ID == v.revision
		pinned = pinned || v.bound
	}
	return ownsRevision || !tracked && rev.ID == p.CurrentRevisionID, pinned
}

// Only the section containing a fence can select the model. An unrelated
// clause on the same page may already be effective at a newer draft revision.
func boundaryRevision(ctx context.Context, q *db.Queries, issue db.Issue, ref string) (db.BoundaryWikiRevisionsRow, error) {
	var selected db.BoundaryWikiRevisionsRow
	params := db.BoundaryWikiRevisionsParams{WorkspaceID: issue.WorkspaceID, ProjectID: issue.ProjectID}
	var versions boundaryVersions
	if ref != "" {
		if n, err := strconv.ParseInt(ref, 10, 32); err == nil && n > 0 {
			params.Number = int32(n)
		} else {
			id, err := util.ParseUUID(ref)
			if err != nil {
				return selected, baselineError(400, "invalid_c4_revision")
			}
			params.Revision = id
		}
	} else {
		var err error
		versions, err = loadBoundaryVersions(ctx, q, issue)
		if err != nil {
			return selected, err
		}
		for key := range versions.effective {
			v, _ := versions.get(key)
			if v.revision.Valid {
				params.Versions = append(params.Versions, v.revision)
			}
		}
	}
	rows, err := q.BoundaryWikiRevisions(ctx, params)
	if err != nil {
		return selected, err
	}
	var models boundaryModels
	for _, row := range rows {
		models.add(row, ref != "")
	}
	return versions.selectRevision(models, ref != "")
}

type boundaryModel struct {
	row      db.BoundaryWikiRevisionsRow
	sections []clauses.Section
}

type boundaryModels []boundaryModel

// The query returns each revision once, newest first. Keep only sections
// containing model fences so the same parse can serve every delivery.
func (models *boundaryModels) add(row db.BoundaryWikiRevisionsRow, explicit bool) {
	var empty c4.Revision
	content := row.ProjectBaselineRevision.ContentMarkdown
	if empty.SameSource(content) {
		return
	}
	model := boundaryModel{row: row}
	if !explicit && row.Enabled {
		for _, part := range clauses.Sections(row.ProjectBaselinePage.ID.String(), content) {
			if !empty.SameSource(part.Body) {
				model.sections = append(model.sections, part)
			}
		}
	}
	*models = append(*models, model)
}

func (versions boundaryVersions) selectRevision(models boundaryModels, explicit bool) (db.BoundaryWikiRevisionsRow, error) {
	var selected db.BoundaryWikiRevisionsRow
	var found, boundModel, ambiguous bool
	for i := range models {
		row := &models[i].row
		p, rev := row.ProjectBaselinePage, row.ProjectBaselineRevision
		if !explicit && rev.ID != p.CurrentRevisionID && !versions.references(rev.ID) {
			continue
		}
		if !row.Enabled {
			return selected, baselineError(409, "engineering_disabled")
		}
		found = true
		eligible, pinned := true, false
		if !explicit {
			eligible, pinned = versions.match(p, rev, models[i].sections)
		}
		if !eligible || boundModel && !pinned {
			continue
		}
		if selected.ProjectBaselineRevision.ID.Valid && pinned == boundModel {
			ambiguous = ambiguous || selected.ProjectBaselinePage.ID != p.ID
			continue
		}
		ambiguous = false
		selected, boundModel = *row, pinned
	}
	if ambiguous {
		return selected, baselineError(409, "ambiguous_c4_revision")
	}
	if !selected.ProjectBaselineRevision.ID.Valid {
		if explicit {
			return selected, pgx.ErrNoRows
		}
		if found {
			return selected, baselineError(422, "c4_no_applicable_revision")
		}
	}
	return selected, nil
}

// Another issue's historical revision cannot make a model-less delivery
// look unavailable. Check membership before treating a fence as found.
func (versions boundaryVersions) references(id pgtype.UUID) bool {
	for key := range versions.effective {
		v, _ := versions.get(key)
		if v.revision == id {
			return true
		}
	}
	return false
}

func (h *Handler) loadBoundaryIssue(w http.ResponseWriter, r *http.Request) (db.Issue, bool) {
	issue, ok := h.loadIssueForUserWithDescription(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return issue, false
	}
	ctx := r.Context()
	hidden, err := issueBaselineHiddenProjects(ctx, r, h.Queries, issue.WorkspaceID)
	if err != nil {
		writeEngineeringError(w, err)
		return issue, false
	}
	if !hidden.CanSeeProject(issue.ProjectID) {
		writeEngineeringError(w, pgx.ErrNoRows)
		return issue, false
	}
	if r.Method != http.MethodGet || r.URL.Query().Has("c4_revision_id") {
		if err = requireEngineering(ctx, h.Queries, issue.WorkspaceID, issue.ProjectID); err != nil {
			writeEngineeringError(w, err)
			return issue, false
		}
	}
	return issue, true
}

// A worktree needs the added lines before it can attach source files. Return
// only coordinates and declared test paths, never model or patch contents.
func (h *Handler) boundaryInputs(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadBoundaryIssue(w, r)
	if !ok {
		return
	}
	if r.URL.Query().Get("preflight") == "true" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	var req struct {
		Revision string `json:"c4_revision_id"`
		Patch    string `json:"patch_text"`
	}
	if !decodeEngineering(w, r, &req) {
		return
	}
	out := struct {
		Added map[string][]int `json:"added_lines"`
		Tests []string         `json:"test_files"`
	}{Added: map[string][]int{}, Tests: []string{}}
	if req.Patch != "" {
		files, err := boundaries.PatchFiles(req.Patch)
		if err != nil {
			writeEngineeringError(w, baselineError(422, err.Error()))
			return
		}
		for _, f := range files {
			out.Added[f.Path] = f.AddedLines
		}
	}
	_, model, err := h.boundaryModel(r.Context(), issue, req.Revision)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if model != nil {
		owners, err := c4.NewOwnership(*model)
		if err != nil {
			writeEngineeringError(w, baselineError(422, err.Error()))
			return
		}
		for _, c := range owners.Components {
			if !c.Contract {
				continue
			}
			for _, test := range c.Tests {
				name, _, _ := strings.Cut(test, "::")
				out.Tests = append(out.Tests, name)
			}
		}
	}
	writeJSON(w, 200, out)
}

func (h *Handler) prBoundaryChecks(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadBoundaryIssue(w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		h.getBoundaryCheck(w, r, issue)
		return
	}
	var req boundaryRequest
	if !decodeEngineering(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.Head) == "" || len(req.Head) > 64 || len(req.Base) > 64 {
		writeEngineeringError(w, baselineError(400, "invalid_patch_revision"))
		return
	}
	row, err := boundaryRevision(r.Context(), h.Queries, issue, req.Revision)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if req.PR.Valid {
		prs, err := h.Queries.ListBoundaryPRs(r.Context(), db.ListBoundaryPRsParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, Pr: req.PR})
		if err != nil || len(prs) != 1 {
			if err == nil {
				err = pgx.ErrNoRows
			}
			writeEngineeringError(w, err)
			return
		}
		pr := prs[0]
		req.kind, req.repository = pr.Kind, boundaryRepository(pr.InstanceUrl, pr.RepoOwner, pr.RepoName)
	}
	result, err := h.runBoundaryCheck(r.Context(), r, issue, row, req)
	if err != nil {
		writeIssueBaselineBindingLockError(w, err)
		return
	}
	if req.PR.Valid {
		h.publishIssuePullRequestsChanged(issue.WorkspaceID.String(), issue.ID)
		h.writeBoundaryReview(w, r, issue, db.ListBoundaryPRsParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, Pr: req.PR})
		return
	}
	writeJSON(w, 200, newBoundaryResponse(result))
}

func (h *Handler) boundaryModel(ctx context.Context, issue db.Issue, ref string) (db.BoundaryWikiRevisionsRow, *c4.C4CanvasModel, error) {
	row, err := boundaryRevision(ctx, h.Queries, issue, ref)
	rev := row.ProjectBaselineRevision
	if err != nil || !rev.ID.Valid {
		return row, nil, err
	}
	model, err := wikiC4Model(ctx, row.ProjectBaselinePage, rev)
	return row, &model, err
}

// Automatic and supplied inputs share a comparison lock. No PR or project
// row is held during parsing. A worktree can enrich a partial diff, but a
// late automatic fetch must never replace that more specific submission.
func (h *Handler) runBoundaryCheck(ctx context.Context, r *http.Request, issue db.Issue, row db.BoundaryWikiRevisionsRow, req boundaryRequest) (db.IssuePrBoundaryCheck, error) {
	var result db.IssuePrBoundaryCheck
	rev := row.ProjectBaselineRevision
	data, err := json.Marshal(struct {
		Patch string
		Files []boundaries.File
	}{req.Patch, req.Files})
	if err != nil {
		return result, err
	}
	digest := fmt.Sprintf("%x", sha256.Sum256(data))
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return result, err
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	if err := q.LockBoundaryInput(ctx, boundaryKey(issue, req, rev.ID)); err != nil {
		return result, err
	}
	prev, err := q.LatestPRBoundaryCheck(ctx, db.LatestPRBoundaryCheckParams{
		WorkspaceID: issue.WorkspaceID, ProjectID: issue.ProjectID, IssueID: issue.ID,
		Pr: req.PR, Head: req.Head, Base: req.Base, Exact: true,
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return result, err
	}
	sameModel := prev.ID.Valid && (!req.PR.Valid || prev.PullRequestKind == req.kind) && prev.C4RevisionID == rev.ID &&
		legacyBoundaryModels{}.matches(ctx, row, prev.C4RevisionID, savedBoundaryScope(prev.BoundaryScope), req.repository)
	sameInput := sameModel && prev.InputSha256 == digest
	var report boundaries.Report
	if !sameInput {
		var model *c4.C4CanvasModel
		if rev.ID.Valid {
			m, err := wikiC4Model(ctx, row.ProjectBaselinePage, rev)
			if err != nil {
				return result, err
			}
			model = &m
		}
		report, err = boundaries.Check(model, req.repository, req.Patch, req.Files)
		if err != nil {
			return result, baselineError(422, err.Error())
		}
	}
	pr, err := pinBoundaryComparison(ctx, r, q, issue, req, rev.ID)
	if err != nil {
		return result, err
	}
	// The snapshot can acquire a file count during analysis. Check it under
	// the comparison lock, including when replaying an identical submission.
	minFiles := 0
	if req.PR.Valid && rev.ID.Valid {
		minFiles = max(1, int(pr.ChangedFiles))
	}
	reuse := sameInput || r == nil && sameModel && prev.InputSha256 != "" && len(prev.ChangedPaths) >= minFiles
	paths := report.ChangedPaths
	if reuse {
		paths = prev.ChangedPaths
	}
	if len(paths) < minFiles || report.Status == "not_applicable" && (!validComparisonSHA(pr.HeadSha) || !validComparisonSHA(pr.BaseSha)) {
		return result, baselineError(422, "incomplete_patch")
	}
	if reuse {
		return prev, nil
	}
	findings, err := json.Marshal(report.Findings)
	if err != nil {
		return result, err
	}
	scope, err := json.Marshal(clauses.BoundaryScope{Repository: req.repository, Reason: report.Reason, ExcludedPaths: report.ExcludedPaths})
	if err != nil {
		return result, err
	}
	result, err = q.CreatePRBoundaryCheck(ctx, db.CreatePRBoundaryCheckParams{
		WorkspaceID: issue.WorkspaceID, ProjectID: issue.ProjectID, IssueID: issue.ID,
		PullRequestKind: pr.Kind, PullRequestID: req.PR, HeadSha: req.Head, BaseSha: req.Base,
		C4RevisionID: rev.ID, C4RevisionNumber: rev.RevisionNumber, C4PageSlug: row.ProjectBaselinePage.Slug,
		Status: report.Status, AllowedCount: report.Allowed, ForbiddenCount: report.Forbidden,
		UnknownCount: report.Unknown, UncoveredCount: report.Uncovered, Findings: findings,
		InputSha256: digest, ChangedPaths: report.ChangedPaths, BoundaryScope: scope,
	})
	if err != nil {
		return result, err
	}
	return result, tx.Commit(ctx)
}

func boundaryKey(issue db.Issue, req boundaryRequest, model pgtype.UUID) string {
	return fmt.Sprintf("%s/%s/%s/%s/%q/%q/%s/%s/%q", issue.WorkspaceID, issue.ProjectID, issue.ID, req.PR, req.Head, req.Base, model, req.kind, c4.RepositoryKey(req.repository))
}

func pinBoundaryComparison(ctx context.Context, r *http.Request, q *db.Queries, issue db.Issue, req boundaryRequest, model pgtype.UUID) (db.LockReviewPatchRow, error) {
	var pr db.LockReviewPatchRow
	if _, err := q.LockIssueBaselineBindingWorkspace(ctx, issue.WorkspaceID); err != nil {
		return pr, err
	}
	if issue.ProjectID.Valid {
		if _, err := q.LabrastroReadEngineeringProject(ctx, db.LabrastroReadEngineeringProjectParams{WorkspaceID: issue.WorkspaceID, ID: issue.ProjectID}); err != nil {
			return pr, err
		}
	}
	if err := requireEngineering(ctx, q, issue.WorkspaceID, issue.ProjectID); err != nil {
		return pr, err
	}
	current, err := q.LockIssueForDescriptionUpdate(ctx, db.LockIssueForDescriptionUpdateParams{WorkspaceID: issue.WorkspaceID, ID: issue.ID})
	if err != nil {
		return pr, err
	}
	if current.ProjectID != issue.ProjectID || r == nil && current.Status != issuestatus.InReview {
		return pr, errIssueBaselineBindingWriteChanged
	}
	if r != nil {
		hidden, err := issueBaselineHiddenProjects(ctx, r, q, issue.WorkspaceID)
		if err != nil {
			return pr, err
		}
		if !hidden.CanSeeProject(issue.ProjectID) {
			return pr, pgx.ErrNoRows
		}
	}
	if !req.PR.Valid {
		return db.LockReviewPatchRow{Kind: "worktree"}, nil
	}
	pr, err = q.LockReviewPatch(ctx, db.LockReviewPatchParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, ID: req.PR})
	if err != nil {
		return pr, err
	}
	if req.Head != pr.HeadSha || req.Base == "" || req.Base != pr.BaseSha || req.kind != pr.Kind ||
		c4.RepositoryKey(req.repository) != c4.RepositoryKey(boundaryRepository(pr.InstanceUrl, pr.RepoOwner, pr.RepoName)) {
		return pr, baselineError(409, "stale_patch")
	}
	selected, err := boundaryRevision(ctx, q, current, "")
	if err != nil {
		return pr, err
	}
	if selected.ProjectBaselineRevision.ID != model {
		return pr, baselineError(409, "stale_model")
	}
	return pr, nil
}

func newBoundaryResponse(check db.IssuePrBoundaryCheck) boundaryResponse {
	return boundaryResponse{IssuePrBoundaryCheck: check, Scope: savedBoundaryScope(check.BoundaryScope), Findings: check.Findings, Candidates: []bindingCandidate{}}
}

func (h *Handler) getBoundaryCheck(w http.ResponseWriter, r *http.Request, issue db.Issue) {
	query := r.URL.Query()
	params := db.ListBoundaryPRsParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, Head: query.Get("head_sha")}
	if ref := query.Get("pull_request_id"); ref != "" {
		id, ok := parseUUIDOrBadRequest(w, ref, "pull_request_id")
		if !ok {
			return
		}
		params.Pr = id
	}
	if ref := query.Get("c4_revision_id"); ref != "" {
		row, err := boundaryRevision(r.Context(), h.Queries, issue, ref)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		params.Revision = row.ProjectBaselineRevision.ID
	}
	h.writeBoundaryReview(w, r, issue, params)
}

func (h *Handler) writeBoundaryReview(w http.ResponseWriter, r *http.Request, issue db.Issue, params db.ListBoundaryPRsParams) {
	result, err := h.boundaryReview(r, issue, params)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	writeJSON(w, 200, result)
}

func (h *Handler) boundaryReview(r *http.Request, issue db.Issue, params db.ListBoundaryPRsParams) (*boundaryResponse, error) {
	ctx := r.Context()
	prs, err := h.Queries.ListBoundaryPRs(ctx, params)
	if err != nil {
		return nil, err
	}
	var historical db.IssuePrBoundaryCheck
	unlinkedReview := len(prs) == 0 && issue.Status == issuestatus.InReview && !params.Pr.Valid && params.Head == "" && !params.Revision.Valid
	if len(prs) == 0 {
		historical, err = h.Queries.LatestPRBoundaryCheck(ctx, db.LatestPRBoundaryCheckParams{
			WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, ProjectID: issue.ProjectID,
			Pr: params.Pr, Head: params.Head, Revision: params.Revision,
		})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
		if !historical.ID.Valid && !unlinkedReview {
			return nil, nil
		}
	}
	current, err := boundaryRevision(ctx, h.Queries, issue, "")
	var modelGap string
	if err != nil {
		var selection *engineeringError
		if !errors.As(err, &selection) {
			return nil, err
		}
		if selection.code == "engineering_disabled" {
			if !historical.ID.Valid {
				return nil, nil
			}
			return nil, err
		}
		modelGap = selection.code
	}
	rev := current.ProjectBaselineRevision
	if unlinkedReview && (rev.ID.Valid || modelGap != "") {
		out := newBoundaryResponse(db.IssuePrBoundaryCheck{Status: "missing", Findings: []byte("[]")})
		out.MissingBasis, out.RecoveryAction = "comparison", "Link a PR and refresh its head and base commits."
		return &out, nil
	}
	if len(prs) == 0 {
		if !historical.ID.Valid {
			return nil, nil
		}
		out := newBoundaryResponse(historical)
		out.StalePatch = historical.PullRequestID.Valid || issue.Status == issuestatus.InReview
		out.StaleModel = modelGap != "" || rev.ID != historical.C4RevisionID
		return &out, nil
	}
	ids := make([]pgtype.UUID, 0, len(prs))
	for _, pr := range prs {
		if pr.CheckID.Valid {
			ids = append(ids, pr.CheckID)
		}
	}
	reports, err := h.Queries.BoundaryReports(ctx, db.BoundaryReportsParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, ProjectID: issue.ProjectID, Ids: ids})
	if err != nil {
		return nil, err
	}
	checks := make(map[pgtype.UUID]db.IssuePrBoundaryCheck, len(reports))
	for _, check := range reports {
		checks[check.ID] = check
	}
	var owners c4.Ownership
	legacy := legacyBoundaryModels{}
	if rev.ID.Valid && modelGap == "" {
		canvas, err := wikiC4Model(ctx, current.ProjectBaselinePage, rev)
		if err != nil {
			return nil, err
		}
		legacy.record(canvas, rev.ID)
		owners, err = c4.NewOwnership(canvas)
		if err != nil {
			modelGap = "c4_invalid_revision"
		}
	}
	var out []boundaryResponse
	for _, pr := range prs {
		if pr.ProjectID != issue.ProjectID {
			return nil, pgx.ErrNoRows
		}
		check, ok := checks[pr.CheckID]
		if !ok {
			if params.Revision.Valid || params.Head != "" && params.Head != pr.HeadSha || issue.Status != issuestatus.InReview && !params.Pr.Valid {
				continue
			}
			check = db.IssuePrBoundaryCheck{PullRequestKind: pr.Kind, PullRequestID: pr.ID, HeadSha: pr.HeadSha, BaseSha: pr.BaseSha,
				C4RevisionID: rev.ID, C4RevisionNumber: rev.RevisionNumber, C4PageSlug: current.ProjectBaselinePage.Slug, Status: "missing", Findings: []byte("[]")}
		}
		resp := newBoundaryResponse(check)
		resp.Number = pr.PrNumber
		resp.StalePatch = ok && (pr.HeadSha != check.HeadSha || pr.BaseSha != check.BaseSha || pr.BaseSha == "" || pr.HeadSha == "" ||
			!legacy.matches(ctx, current, check.C4RevisionID, resp.Scope, boundaryRepository(pr.InstanceUrl, pr.RepoOwner, pr.RepoName)))
		resp.StaleModel = ok && (modelGap != "" || rev.ID != check.C4RevisionID)
		switch {
		case modelGap != "":
			resp.MissingBasis, resp.RecoveryAction = modelGap, "Select an applicable Wiki C4 revision and rerun the check."
		case !rev.ID.Valid:
			if !ok {
				resp.Status = "no_model"
			}
		case pr.HeadSha == "" || pr.BaseSha == "":
			resp.MissingBasis, resp.RecoveryAction = "comparison", "Refresh the linked PR snapshot to obtain head_sha and base_sha."
		case !ok || resp.StalePatch || resp.StaleModel:
			resp.MissingBasis = "patch"
			base := pr.BaseSha
			if !validComparisonSHA(base) {
				base = "<base-sha>"
			}
			resp.RecoveryAction = fmt.Sprintf("multica issue boundary-check run %s --pr %s --worktree . --base-sha %s", issue.ID, pr.ID, base)
		}
		if resp.Status == "no_model" && resp.MissingBasis != "" {
			resp.Status = "missing"
		}
		out = append(out, resp)
	}
	if len(out) == 0 {
		return nil, nil
	}
	if rev.ID.Valid && modelGap == "" {
		if err := h.boundaryCandidates(r, issue, owners, out); err != nil {
			return nil, err
		}
	}
	out[0].Additional = out[1:]
	return &out[0], nil
}
