package handler

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strconv"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) RegisterLabrastroC4CanvasRoutes(r chi.Router) {
	const base = "/api/projects/{id}/baseline"
	const canvas = base + "/pages/{page}/c4"
	r.Post(base+"/c4/validate", h.validateC4)
	r.Get(canvas, h.readC4("inspect"))
	r.Get(canvas+"/diff", h.readC4("diff"))
	r.Get(canvas+"/export", h.readC4("export"))
}

func (h *Handler) c4Reader(w http.ResponseWriter, r *http.Request) *engineeringState {
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return nil
	}
	if err := s.wikiRequireEnabled(); err != nil {
		writeEngineeringError(w, err)
		return nil
	}
	return s
}

func (h *Handler) validateC4(w http.ResponseWriter, r *http.Request) {
	if h.c4Reader(w, r) == nil {
		return
	}
	var req struct {
		PageSlug string `json:"page_slug"`
		Markdown string `json:"content_markdown"`
	}
	if !decodeEngineering(w, r, &req) {
		return
	}
	if len(req.Markdown) > engineering.MaxWikiContentBytes {
		writeEngineeringError(w, baselineError(413, "baseline_content_too_large"))
		return
	}
	model, err := c4.Parse(r.Context(), c4.Revision{PageSlug: req.PageSlug}, req.Markdown)
	if err != nil {
		writeEngineeringError(w, baselineError(503, "c4_compiler_unavailable"))
		return
	}
	writeJSON(w, 200, model)
}

func wikiC4Model(ctx context.Context, page db.ProjectBaselinePage, rev db.ProjectBaselineRevision) (c4.C4CanvasModel, error) {
	// Keep historical references navigable after the page is renamed.
	model, err := c4.Parse(ctx, c4.Revision{
		PageSlug: page.Slug, PageID: uuidToString(page.ID), RevisionID: uuidToString(rev.ID),
		Number: rev.RevisionNumber, Latest: page.LastRevisionNumber,
	}, rev.ContentMarkdown)
	if err != nil {
		return model, baselineError(503, "c4_compiler_unavailable")
	}
	return model, nil
}

func (h *Handler) readC4(action string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s := h.c4Reader(w, r)
		if s == nil {
			return
		}
		ctx, q := r.Context(), r.URL.Query()
		pages, i, ok := s.wikiResolvePage(ctx, w, chi.URLParam(r, "page"))
		if !ok {
			return
		}
		page := pages[i]
		load := func(key string) (c4.C4CanvasModel, error) {
			n := page.LastRevisionNumber
			if q.Has(key) || key == "from" {
				number, err := strconv.ParseInt(q.Get(key), 10, 32)
				if err != nil || number < 1 {
					return c4.C4CanvasModel{}, baselineError(400, "invalid_request")
				}
				n = int32(number)
			}
			rev, err := s.wikiRevisionByNumber(ctx, page.ID, n)
			if err != nil {
				return c4.C4CanvasModel{}, err
			}
			model, err := wikiC4Model(ctx, page, rev)
			if err != nil {
				return model, err
			}
			if action == "diff" && len(model.Diagnostics) > 0 {
				return model, baselineError(422, "c4_invalid_revision")
			}
			return model, nil
		}
		if action == "diff" {
			from, err := load("from")
			if err != nil {
				writeEngineeringError(w, err)
				return
			}
			to, err := load("to")
			if err != nil {
				writeEngineeringError(w, err)
				return
			}
			writeJSON(w, 200, c4.Diff(from, to))
			return
		}
		model, err := load("revision")
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		if action == "export" {
			if format := q.Get("format"); format != "" && format != "c4" {
				writeEngineeringError(w, baselineError(400, "invalid_request"))
				return
			}
			if model.Source == "" {
				writeEngineeringError(w, baselineError(404, "c4_missing"))
				return
			}
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s-r%d.c4"`, model.PageSlug, model.Number))
			fmt.Fprintf(w, "// Read-only export. Edit only in Wiki. Page %s (%s) r%d (%s) sha256 %s\n%s", model.PageSlug, model.PageID, model.Number, model.RevisionID, model.SHA, model.Source)
			return
		}
		if id := q.Get("view"); id != "" && len(model.Diagnostics) == 0 {
			index := slices.IndexFunc(model.Views, func(v c4.View) bool { return v.ID == id })
			if index < 0 {
				writeEngineeringError(w, baselineError(404, "c4_view_not_found"))
				return
			}
			model.Views = model.Views[index : index+1]
		}
		writeJSON(w, 200, model)
	}
}
