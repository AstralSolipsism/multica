package handler

import (
	"net/http"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) LabrastroWikiGraph(w http.ResponseWriter, r *http.Request) {
	if len(r.URL.Query()) != 0 {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	if err := s.wikiRequireEnabled(); err != nil {
		writeEngineeringError(w, err)
		return
	}
	ctx := r.Context()
	params := db.LabrastroListBaselinePagesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID}
	pages, err := s.q.LabrastroListBaselinePages(ctx, params)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	idx, err := s.cachedWikiIndex(ctx, pages)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	rows, err := s.q.LabrastroBaselineGraphSignals(ctx, db.LabrastroBaselineGraphSignalsParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	signals := make(map[pgtype.UUID]engineering.WikiGraphPageSignals, len(rows))
	for _, row := range rows {
		signals[row.PageID] = engineering.WikiGraphPageSignals{HasOpenThreads: row.HasOpenThreads, RelatedIssueCount: row.RelatedIssueCount}
	}
	writeJSON(w, http.StatusOK, engineering.BuildWikiGraph(pages, idx, signals))
}
