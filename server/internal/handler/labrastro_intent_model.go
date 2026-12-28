package handler

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/engineering/intentmodel"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) RegisterLabrastroIntentModelRoutes(r chi.Router) {
	r.Get("/api/projects/{id}/baseline/intent-model", h.readIntentModel)
}

// EvaluateIntent is only called by the authorized, budgeted scheduler.
func (*Handler) EvaluateIntent(ctx context.Context, input json.RawMessage) (json.RawMessage, error) {
	return intentmodel.Evaluate(ctx, input)
}

type intentModelOrigin struct {
	Project   string `json:"project_id"`
	Page      string `json:"page_id"`
	Slug      string `json:"page_slug"`
	Section   string `json:"section"`
	Revision  string `json:"revision_id"`
	Number    int32  `json:"revision_number"`
	Clause    string `json:"clause_id"`
	Version   string `json:"clause_version_id"`
	Semantic  string `json:"semantic_version_id"`
	Proposal  string `json:"proposal_id,omitempty"`
	Base      int32  `json:"base_revision_number,omitempty"`
	Candidate string `json:"candidate_sha256,omitempty"`
}

type intentModelView struct {
	Origin intentModelOrigin `json:"origin"`
	intentmodel.Manifest
}

func (h *Handler) readIntentModel(w http.ResponseWriter, r *http.Request) {
	s := h.c4Reader(w, r)
	if s == nil {
		return
	}
	if _, err := s.traceAccess(r); err != nil {
		writeEngineeringError(w, err)
		return
	}
	ctx, q := r.Context(), r.URL.Query()
	n, err := strconv.ParseInt(q.Get("revision"), 10, 32)
	if err != nil || n < 1 || q.Get("section") == "" || q.Get("page") == "" {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	catalog, err := s.c4Catalog(ctx)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	i := wikiPageRef(catalog.pages, q.Get("page"))
	if i < 0 {
		writeEngineeringError(w, pgx.ErrNoRows)
		return
	}
	page := catalog.pages[i]
	rev, err := s.wikiRevisionByNumber(ctx, page.ID, int32(n))
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	origin := intentModelOrigin{Project: rev.ProjectID.String(), Page: rev.PageID.String(), Slug: rev.Slug, Section: q.Get("section"), Revision: rev.ID.String(), Number: rev.RevisionNumber}
	body, line, err := h.intentSection(ctx, catalog, page, rev, &origin)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if q.Has("proposal_id") {
		id, ok := parseUUIDOrBadRequest(w, q.Get("proposal_id"), "proposal_id")
		if !ok {
			return
		}
		proposals, err := s.q.ListWikiProposals(ctx, db.ListWikiProposalsParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		for _, p := range proposals {
			if p.ID != id || p.PageID != page.ID || p.Section != origin.Section {
				continue
			}
			if p.BaseRevisionNumber != origin.Number {
				writeEngineeringError(w, baselineError(409, "baseline_conflict"))
				return
			}
			origin.Proposal, origin.Base = p.ID.String(), p.BaseRevisionNumber
			origin.Candidate = fmt.Sprintf("%x", sha256.Sum256([]byte(p.ContentMarkdown)))
			body = strings.TrimSpace(p.ContentMarkdown)
			break
		}
		if origin.Proposal == "" {
			writeEngineeringError(w, pgx.ErrNoRows)
			return
		}
	}
	writeJSON(w, http.StatusOK, intentModelView{origin, intentmodel.Inspect(body, line)})
}

// Resolve the clause as of this revision, including unchanged sections that
// inherited a version from an earlier save. Do not seed or update the ledger.
func (h *Handler) intentSection(ctx context.Context, catalog c4Catalog, page db.ProjectBaselinePage, rev db.ProjectBaselineRevision, o *intentModelOrigin) (string, int, error) {
	comparison := impactComparison{catalog: catalog, page: page, before: rev, after: rev}
	snapshots, err := comparison.impactSections(ctx, h.DB)
	if err != nil {
		return "", 0, err
	}
	offset := 0
	for _, part := range snapshots[0] {
		start := offset + strings.Index(rev.ContentMarkdown[offset:], part.Body)
		offset = start + len(part.Body)
		if part.Anchor != o.Section || part.Semantic == "" {
			continue
		}
		o.Clause, o.Semantic = part.ID, part.Semantic
		err = h.DB.QueryRow(ctx, `SELECT v.id::text FROM project_baseline_clause_version v
 JOIN project_baseline_revision r ON (r.workspace_id,r.project_id,r.id)=(v.workspace_id,v.project_id,v.revision_id)
 WHERE v.workspace_id=$1 AND v.project_id=$2 AND r.page_id=$3 AND r.revision_number<=$4
 AND v.clause_id=$5 AND v.semantic_version_id=$6 AND v.content_sha256=$7
 ORDER BY r.revision_number DESC LIMIT 1`, rev.WorkspaceID, rev.ProjectID, rev.PageID, rev.RevisionNumber, parseUUID(o.Clause), parseUUID(o.Semantic), part.Hash).Scan(&o.Version)
		return part.Body, 1 + strings.Count(rev.ContentMarkdown[:start], "\n"), err
	}
	return "", 0, pgx.ErrNoRows
}
