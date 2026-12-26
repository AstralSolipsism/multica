package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/boundaries"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) RegisterLabrastroPRBoundaryCheckRoutes(r chi.Router) {
	r.Get("/boundary-checks", h.prBoundaryChecks)
	r.Post("/boundary-checks", h.prBoundaryChecks)
}

type boundaryRequest struct {
	PR       pgtype.UUID       `json:"pull_request_id"`
	Head     string            `json:"head_sha"`
	Base     string            `json:"base_sha"`
	Revision string            `json:"c4_revision_id"`
	Patch    string            `json:"patch_text"`
	Files    []boundaries.File `json:"changed_files"`
}

type boundaryResponse struct {
	db.IssuePrBoundaryCheck
	Findings   json.RawMessage `json:"findings"`
	StalePatch bool            `json:"stale_patch"`
	StaleModel bool            `json:"stale_model"`
}

type boundaryVersion struct {
	revision pgtype.UUID
	hash     string
	bound    bool
}

type boundaryVersions map[string]boundaryVersion

func loadBoundaryVersions(ctx context.Context, q *db.Queries, issue db.Issue) (boundaryVersions, error) {
	versions := boundaryVersions{}
	rows, err := q.BoundaryClauseVersions(ctx, db.BoundaryClauseVersionsParams{WorkspaceID: issue.WorkspaceID, ProjectID: issue.ProjectID, IssueID: issue.ID})
	if err != nil {
		return nil, err
	}
	for _, v := range rows {
		if v.Target.Valid && v.Target != v.Effective {
			var scope clauses.Scope
			if err := json.Unmarshal(v.AppliesToScope, &scope); err != nil {
				return nil, err
			}
			if !scope.Applies(issue.ID, v.Milestone, issue.CreatedAt.Time, v.ApprovedAt.Time) {
				v.Target = pgtype.UUID{}
			}
		}
		// Several relations can bind the same clause. An applicable
		// pending target takes precedence over an effective binding.
		if v.Target.Valid && (v.Target != v.Effective || !versions[v.ClauseKey].bound) {
			versions[v.ClauseKey] = boundaryVersion{v.Target, v.TargetHash.String, true}
		} else if !versions[v.ClauseKey].bound {
			versions[v.ClauseKey] = boundaryVersion{v.Effective, v.EffectiveHash.String, false}
		}
	}
	return versions, nil
}

// A draft rename changes the live key of an implicit heading. Match its
// original content only within the same page, preserving explicit identities.
func (versions boundaryVersions) lookup(page string, part clauses.Section) (boundaryVersion, bool) {
	if v, ok := versions[part.Key]; ok || part.Explicit {
		return v, ok
	}
	for key, v := range versions {
		if v.hash == part.Hash && strings.HasPrefix(key, page+"#") {
			return v, true
		}
	}
	return boundaryVersion{}, false
}

// Multiple fences share one model. A snapshot must match every model
// section and belong to at least one of their selected versions.
func (versions boundaryVersions) match(p db.ProjectBaselinePage, rev db.ProjectBaselineRevision) (eligible, pinned bool) {
	var tracked, ownsRevision bool
	var empty c4.Revision
	page := p.ID.String()
	for _, part := range clauses.Sections(page, rev.ContentMarkdown) {
		if empty.SameSource(part.Body) {
			continue
		}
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
		for _, v := range versions {
			if v.revision.Valid {
				params.Versions = append(params.Versions, v.revision)
			}
		}
	}
	rows, err := q.BoundaryWikiRevisions(ctx, params)
	if err != nil {
		return selected, err
	}
	var empty c4.Revision
	var found, boundModel, ambiguous bool
	for _, row := range rows {
		p, rev := row.ProjectBaselinePage, row.ProjectBaselineRevision
		if empty.SameSource(rev.ContentMarkdown) {
			continue
		}
		if !row.Enabled {
			return selected, baselineError(409, "engineering_disabled")
		}
		found = true
		eligible, pinned := true, false
		if ref == "" {
			eligible, pinned = versions.match(p, rev)
		}
		if !eligible || boundModel && !pinned {
			continue
		}
		if selected.ProjectBaselineRevision.ID.Valid && pinned == boundModel {
			ambiguous = ambiguous || selected.ProjectBaselinePage.ID != p.ID
			continue
		}
		ambiguous = false
		selected, boundModel = row, pinned
	}
	if ambiguous {
		return selected, baselineError(409, "ambiguous_c4_revision")
	}
	if !selected.ProjectBaselineRevision.ID.Valid {
		if ref != "" {
			return selected, pgx.ErrNoRows
		}
		if found {
			return selected, baselineError(422, "c4_no_applicable_revision")
		}
	}
	return selected, nil
}

func (h *Handler) prBoundaryChecks(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUserWithDescription(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	ctx := r.Context()
	hidden, err := issueBaselineHiddenProjects(ctx, r, h.Queries, issue.WorkspaceID)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if !hidden.CanSeeProject(issue.ProjectID) {
		writeEngineeringError(w, pgx.ErrNoRows)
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
	result, err := h.runBoundaryCheck(r, issue, req)
	if err != nil {
		writeIssueBaselineBindingLockError(w, err)
		return
	}
	writeJSON(w, 200, boundaryResponse{IssuePrBoundaryCheck: result, Findings: result.Findings})
}

func (h *Handler) runBoundaryCheck(r *http.Request, issue db.Issue, req boundaryRequest) (db.IssuePrBoundaryCheck, error) {
	ctx := r.Context()
	var result db.IssuePrBoundaryCheck
	row, err := boundaryRevision(ctx, h.Queries, issue, req.Revision)
	if err != nil {
		return result, err
	}
	rev := row.ProjectBaselineRevision
	var model *c4.C4CanvasModel
	if rev.ID.Valid {
		m, err := wikiC4Model(ctx, row.ProjectBaselinePage, rev)
		if err != nil {
			return result, err
		}
		model = &m
	}
	report, err := boundaries.Check(model, req.Patch, req.Files)
	if err != nil {
		return result, baselineError(422, err.Error())
	}
	findings, err := json.Marshal(report.Findings)
	if err != nil {
		return result, err
	}

	// Compile and parse outside the transaction. Recheck access, project
	// ownership and the linked PR head immediately before appending evidence.
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return result, err
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	_, hidden, err := h.lockIssueBaselineBindingWrite(ctx, r, q, issue)
	if err != nil {
		return result, err
	}
	if !hidden.CanSeeProject(issue.ProjectID) {
		return result, pgx.ErrNoRows
	}
	kind := "worktree"
	if req.PR.Valid {
		pr, err := q.BoundaryLinkedPR(ctx, db.BoundaryLinkedPRParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, ID: req.PR})
		if err != nil {
			return result, err
		}
		if req.Head != pr.HeadSha {
			return result, baselineError(409, "stale_patch")
		}
		kind = pr.Kind
	}
	result, err = q.CreatePRBoundaryCheck(ctx, db.CreatePRBoundaryCheckParams{
		WorkspaceID: issue.WorkspaceID, ProjectID: issue.ProjectID, IssueID: issue.ID,
		PullRequestKind: kind, PullRequestID: req.PR, HeadSha: req.Head, BaseSha: req.Base,
		C4RevisionID: rev.ID, C4RevisionNumber: rev.RevisionNumber, C4PageSlug: row.ProjectBaselinePage.Slug,
		Status: report.Status, AllowedCount: report.Allowed, ForbiddenCount: report.Forbidden,
		UnknownCount: report.Unknown, UncoveredCount: report.Uncovered, Findings: findings,
	})
	if err != nil {
		return result, err
	}
	return result, tx.Commit(ctx)
}

func (h *Handler) getBoundaryCheck(w http.ResponseWriter, r *http.Request, issue db.Issue) {
	ctx, query := r.Context(), r.URL.Query()
	params := db.LatestPRBoundaryCheckParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, ProjectID: issue.ProjectID, Head: query.Get("head_sha")}
	if ref := query.Get("pull_request_id"); ref != "" {
		id, ok := parseUUIDOrBadRequest(w, ref, "pull_request_id")
		if !ok {
			return
		}
		params.Pr = id
	}
	if ref := query.Get("c4_revision_id"); ref != "" {
		row, err := boundaryRevision(ctx, h.Queries, issue, ref)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		params.Revision = row.ProjectBaselineRevision.ID
	}
	check, err := h.Queries.LatestPRBoundaryCheck(ctx, params)
	if errors.Is(err, pgx.ErrNoRows) {
		writeJSON(w, 200, nil)
		return
	}
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	resp := boundaryResponse{IssuePrBoundaryCheck: check, Findings: check.Findings}
	if check.PullRequestID.Valid {
		pr, err := h.Queries.BoundaryLinkedPR(ctx, db.BoundaryLinkedPRParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, ID: check.PullRequestID})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			writeEngineeringError(w, err)
			return
		}
		resp.StalePatch = pr.HeadSha != check.HeadSha
	}
	current, err := boundaryRevision(ctx, h.Queries, issue, "")
	if err != nil {
		var e *engineeringError
		if !errors.As(err, &e) || e.code == "engineering_disabled" {
			writeEngineeringError(w, err)
			return
		}
	}
	resp.StaleModel = err != nil || current.ProjectBaselineRevision.ID != check.C4RevisionID
	writeJSON(w, 200, resp)
}
