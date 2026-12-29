package handler

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/multica-ai/multica/server/internal/engineering"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type wikiMapPage struct {
	wikiPageResponse
	Map   engineering.PageMap `json:"map"`
	Depth int                 `json:"depth"`
}

func (h *Handler) LabrastroWikiMap(w http.ResponseWriter, r *http.Request) {
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	pages, err := s.q.LabrastroListBaselinePages(r.Context(), db.LabrastroListBaselinePagesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	idx, err := s.cachedWikiIndex(r.Context(), pages)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	tree := engineering.WikiTree(pages)
	ref := r.URL.Query().Get("page")
	if ref != "" {
		i := tree.Resolve(ref)
		if i < 0 || pages[i].ArchivedAt.Valid {
			writeEngineeringError(w, baselineError(404, "baseline_page_not_found"))
			return
		}
		p := pages[i]
		writeJSON(w, 200, map[string]any{"pages": []wikiMapPage{{wikiPageJSON(p), h.enrichWikiMap(r.Context(), p, idx.Map(p.Slug)), tree.Depth(p.ID)}}})
		return
	}
	out := []wikiMapPage{}
	hashes := []string{}
	for _, p := range pages {
		if p.ArchivedAt.Valid {
			continue
		}
		m := idx.Map(p.Slug)
		if len(m.Sections) > 0 {
			hashes = append(hashes, m.Sections[0].SHA)
		}
		out = append(out, wikiMapPage{wikiPageJSON(p), m, tree.Depth(p.ID)})
	}
	summaries, _ := h.summaryValues(r.Context(), s.project.WorkspaceID, s.project.ID, hashes)
	for i := range out {
		m := &out[i].Map
		if m.AdoptsFirstSummary() {
			if summary, ok := summaries[m.Sections[0].SHA]; ok {
				m.Summary = summary
			}
		}
		headings := []engineering.MapSection{}
		for _, section := range m.Sections {
			if section.Level == 2 {
				headings = append(headings, engineering.MapSection{Heading: section.Heading})
			}
		}
		m.Sections = headings
	}
	writeJSON(w, 200, map[string]any{"pages": out})
}
func (h *Handler) LabrastroWikiImpact(w http.ResponseWriter, r *http.Request) {
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	if err := s.wikiRequireEnabled(); err != nil {
		writeEngineeringError(w, err)
		return
	}
	q := r.URL.Query()
	depth := 2
	if val := q.Get("depth"); val != "" {
		n, e := strconv.Atoi(val)
		if e != nil || n < 1 || n > 2 {
			writeEngineeringError(w, baselineError(400, "invalid_request"))
			return
		}
		depth = n
	}
	pages, i, ok := s.wikiResolvePage(r.Context(), w, q.Get("page"))
	if !ok {
		return
	}
	p := pages[i]
	if p.ArchivedAt.Valid {
		writeEngineeringError(w, baselineError(404, "baseline_page_not_found"))
		return
	}
	idx, err := s.cachedWikiIndex(r.Context(), pages)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	section := ""
	if ref := q.Get("section"); ref != "" {
		// Impact targets match the H1–H4 outline directly; H4 is not a link anchor.
		// Anchors outrank titles, as in link resolution: an earlier `#### Retry`
		// must not shadow a later `## Retry`.
		outline := idx.Map(p.Slug).Sections
		for _, heading := range outline {
			if strings.EqualFold(heading.Anchor, ref) {
				section = heading.Anchor
				break
			}
		}
		if section == "" {
			for _, heading := range outline {
				if strings.EqualFold(heading.Title, ref) {
					section = heading.Anchor
					break
				}
			}
		}
		if section == "" {
			writeEngineeringError(w, baselineError(404, "baseline_section_not_found"))
			return
		}
	}
	nodes := idx.Impact(p.Slug, section, depth)
	open, _, err := wikiOpenThreads(r.Context(), s, p, idx.ImpactAnchors(p.Slug, section))
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	issues, err := h.wikiImpactIssues(r.Context(), s, pages, nodes)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"slug": p.Slug, "section": section, "impact": nodes, "open_threads": open, "related_issues": issues})
}
