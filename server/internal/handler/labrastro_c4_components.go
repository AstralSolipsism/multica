package handler

import (
	"context"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) RegisterLabrastroC4ComponentRoutes(r chi.Router) {
	r.Get("/api/projects/{id}/baseline/c4/components", h.c4Components)
}

type c4Clause struct {
	ID      pgtype.UUID `json:"clause_id"`
	Key     string      `json:"clause_key"`
	Page    string      `json:"page_slug,omitempty"`
	Anchor  string      `json:"section_anchor,omitempty"`
	Title   string      `json:"title,omitempty"`
	Retired bool        `json:"retired,omitempty"`
}

type c4ComponentItem struct {
	c4.Reference
	Clauses []c4Clause                          `json:"clauses"`
	History []db.ListC4ComponentPullRequestsRow `json:"historical_prs"`
}

func (h *Handler) c4Components(w http.ResponseWriter, r *http.Request) {
	s := h.c4Reader(w, r)
	if s == nil {
		return
	}
	ctx, q := r.Context(), r.URL.Query()
	hidden, err := issueBaselineHiddenProjects(ctx, r, s.q, s.project.WorkspaceID)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if !hidden.CanSeeProject(s.project.ID) {
		writeEngineeringError(w, pgx.ErrNoRows)
		return
	}
	var revision int32
	if q.Has("revision") {
		n, err := strconv.ParseInt(q.Get("revision"), 10, 32)
		if err != nil || n <= 0 {
			writeEngineeringError(w, baselineError(400, "invalid_request"))
			return
		}
		revision = int32(n)
	}
	items, err := s.findC4Components(ctx, q.Get("page"), revision, strings.TrimSpace(q.Get("query")))
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	byClause := map[pgtype.UUID][]int{}
	for i, item := range items {
		for _, clause := range item.Clauses {
			if clause.ID.Valid {
				byClause[clause.ID] = append(byClause[clause.ID], i)
			}
		}
	}
	if len(byClause) > 0 {
		prs, err := s.q.ListC4ComponentPullRequests(ctx, db.ListC4ComponentPullRequestsParams{
			WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID,
			ClauseIds: slices.Collect(maps.Keys(byClause)), HiddenProjectIds: hidden.Param(),
		})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		for _, pr := range prs {
			for _, i := range byClause[pr.ClauseID] {
				items[i].History = append(items[i].History, pr)
			}
		}
	}
	writeJSON(w, 200, map[string]any{"items": items, "issue_prefix": s.issuePrefix})
}

// Resolve only explicit references, including page-qualified anchors. An
// unregistered key stays visible but cannot pull in another page's evidence.
func (s *engineeringState) c4Clauses(ctx context.Context, pages []db.ProjectBaselinePage) (map[string]c4Clause, error) {
	rows, err := s.clauseRows(ctx)
	if err != nil {
		return nil, err
	}
	slugs := map[pgtype.UUID]string{}
	for _, p := range pages {
		slugs[p.ID] = p.Slug
	}
	refs := map[string]c4Clause{}
	for _, row := range rows {
		page := slugs[row.PageID]
		key := row.ClauseKey
		anchor := strings.TrimPrefix(key, row.PageID.String()+"#")
		c := c4Clause{ID: row.ID, Key: key, Page: page, Anchor: anchor, Title: row.Title, Retired: row.Retired}
		refs[row.ID.String()] = c
		if row.ClauseKind == "c4_element" {
			refs["element:"+page+"#"+key] = c
		} else if row.ClauseKind == "markdown_section" {
			for _, alias := range []string{key, page + "#" + anchor} {
				if !row.Retired || !refs[alias].ID.Valid {
					refs[alias] = c
				}
			}
		}
	}
	return refs, nil
}

func componentItem(c c4.Component, refs map[string]c4Clause) c4ComponentItem {
	item := c4ComponentItem{Reference: c.Reference(), Clauses: []c4Clause{}, History: []db.ListC4ComponentPullRequestsRow{}}
	if clause, ok := refs["element:"+c.PageSlug+"#"+c.FQN]; ok {
		item.Clauses = append(item.Clauses, clause)
	}
	for _, ref := range c.ClauseRefs {
		key := strings.TrimSpace(ref)
		if strings.HasPrefix(key, "#") {
			key = c.PageSlug + key
		}
		clause, ok := refs[key]
		if !ok {
			clause = c4Clause{Key: key}
		}
		if !slices.Contains(item.Clauses, clause) {
			item.Clauses = append(item.Clauses, clause)
		}
	}
	return item
}

func (s *engineeringState) findC4Components(ctx context.Context, page string, revision int32, query string) ([]c4ComponentItem, error) {
	pages, err := s.q.LabrastroListBaselinePages(ctx, db.LabrastroListBaselinePagesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		return nil, err
	}
	refs, err := s.c4Clauses(ctx, pages)
	if err != nil {
		return nil, err
	}
	if page != "" {
		i := wikiPageRef(pages, page)
		if i < 0 {
			return nil, pgx.ErrNoRows
		}
		pages = pages[i : i+1]
	}
	pages = slices.DeleteFunc(pages, func(p db.ProjectBaselinePage) bool {
		return (p.ArchivedAt.Valid && page == "") || p.LastRevisionNumber < revision
	})
	if revision > 0 && len(pages) == 0 {
		return nil, pgx.ErrNoRows
	}
	var current map[pgtype.UUID]db.ProjectBaselineRevision
	if revision == 0 {
		current, err = s.wikiCurrentRevisions(ctx, pages)
		if err != nil {
			return nil, err
		}
	}
	var models []c4.C4CanvasModel
	for _, p := range pages {
		rev := current[p.CurrentRevisionID]
		if revision > 0 {
			rev, err = s.wikiRevisionByNumber(ctx, p.ID, revision)
			if err != nil {
				return nil, err
			}
		}
		model, err := wikiC4Model(ctx, p, rev)
		if err != nil {
			return nil, err
		}
		if len(model.Diagnostics) > 0 {
			return nil, baselineError(422, "c4_invalid_revision")
		}
		models = append(models, model)
	}
	idx, err := c4.NewOwnership(models...)
	if err != nil {
		return nil, baselineError(422, err.Error())
	}
	items := []c4ComponentItem{}
	for _, c := range idx.Components {
		item := componentItem(c, refs)
		if query == "" || query == c.FQN || slices.Contains(c.Tests, query) || slices.ContainsFunc(item.Clauses, func(cl c4Clause) bool {
			return query == cl.Key || cl.ID.Valid && cl.ID == refs[query].ID
		}) {
			items = append(items, item)
		}
	}
	if len(items) == 0 && query != "" && !strings.Contains(query, "::") {
		if owner, err := idx.OwnerOf(query); err != nil {
			return nil, baselineError(400, err.Error())
		} else if owner != nil {
			items = append(items, componentItem(*owner, refs))
		}
	}
	missing := len(items) == 0 && query != "" && !strings.ContainsAny(query, "/\\#:")
	for _, p := range pages {
		before := idx
		if missing && (revision == 0 || revision == p.LastRevisionNumber) {
			prev, err := s.lastC4Declaration(ctx, p, query)
			if err != nil {
				return nil, err
			}
			if prev != nil {
				before = *prev
				items = append(items, componentItem(*prev.Find(p.ID.String(), query), refs))
			}
		}
		var stale []*c4.Reference
		for i := range items {
			if items[i].PageID == p.ID.String() && items[i].Stale {
				stale = append(stale, &items[i].Reference)
			}
		}
		if len(stale) > 0 {
			if err := s.advanceC4(ctx, p, before, stale); err != nil {
				return nil, err
			}
		}
	}
	return items, nil
}

// Only an unresolved name needs to look backwards. Never restore a retired
// directory mapping into the active path index.
func (s *engineeringState) lastC4Declaration(ctx context.Context, p db.ProjectBaselinePage, fqn string) (*c4.Ownership, error) {
	name := fqn[strings.LastIndexByte(fqn, '.')+1:]
	for end := p.LastRevisionNumber - 1; end > 0; end -= 20 {
		rows, err := s.wikiWindow(ctx, p.ID, max(0, end-20), end)
		if err != nil {
			return nil, err
		}
		for _, rev := range slices.Backward(rows) {
			if !strings.Contains(rev.ContentMarkdown, name) {
				continue
			}
			model, err := wikiC4Model(ctx, p, rev)
			if err != nil {
				return nil, err
			}
			if len(model.Diagnostics) == 0 && slices.ContainsFunc(model.Elements, func(e c4.Element) bool { return e.ID == fqn }) {
				idx, err := c4.NewOwnership(model)
				if err != nil {
					return nil, baselineError(422, err.Error())
				}
				return &idx, nil
			}
		}
	}
	return nil, nil
}

func (s *engineeringState) advanceC4(ctx context.Context, page db.ProjectBaselinePage, before c4.Ownership, refs []*c4.Reference) error {
	for start := refs[0].Number; start < page.LastRevisionNumber; start += 20 {
		rows, err := s.wikiWindow(ctx, page.ID, start, min(start+20, page.LastRevisionNumber))
		if err != nil {
			return err
		}
		for _, rev := range rows {
			m, err := wikiC4Model(ctx, page, rev)
			if err != nil {
				return err
			}
			if len(m.Diagnostics) > 0 {
				if m.Stale {
					continue
				}
				return baselineError(422, "c4_invalid_revision")
			}
			after, err := c4.NewOwnership(m)
			if err != nil {
				return baselineError(422, err.Error())
			}
			for _, ref := range refs {
				ref.Advance(before, after)
			}
			before = after
		}
	}
	return nil
}
