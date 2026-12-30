package handler

import (
	"cmp"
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
	candidates []pgtype.UUID
	ID         pgtype.UUID `json:"clause_id"`
	Key        string      `json:"clause_key"`
	Page       string      `json:"page_slug,omitempty"`
	Anchor     string      `json:"section_anchor,omitempty"`
	Title      string      `json:"title,omitempty"`
	Retired    bool        `json:"retired,omitempty"`
}

func (c c4Clause) matches(other c4Clause) bool {
	return c.ID == other.ID && c.Key == other.Key
}

func (c c4Clause) targets() []pgtype.UUID {
	if len(c.candidates) > 0 {
		return c.candidates
	}
	return []pgtype.UUID{c.ID}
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
	lookup := c4Lookup{kind: q.Get("kind"), value: strings.TrimSpace(q.Get("query"))}
	if lookup.kind != "" && (lookup.value == "" || !slices.Contains([]string{"component", "path", "clause"}, lookup.kind)) {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	catalog, err := s.c4Catalog(ctx)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	items, err := s.lookupC4Components(ctx, catalog, q.Get("page"), revision, lookup)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err := s.loadC4History(ctx, items, hidden.Param()); err != nil {
		writeEngineeringError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items, "issue_prefix": s.issuePrefix})
}

func (s *engineeringState) loadC4History(ctx context.Context, items []c4ComponentItem, hidden []pgtype.UUID) error {
	byClause := map[pgtype.UUID][]int{}
	for i, item := range items {
		for _, clause := range item.Clauses {
			if clause.ID.Valid {
				byClause[clause.ID] = append(byClause[clause.ID], i)
			}
		}
	}
	if len(byClause) == 0 {
		return nil
	}
	prs, err := s.q.ListC4ComponentPullRequests(ctx, db.ListC4ComponentPullRequestsParams{
		WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID,
		ClauseIds: slices.Collect(maps.Keys(byClause)), HiddenProjectIds: hidden,
	})
	if err != nil {
		return err
	}
	// Several clauses may connect the same component to the same issue and PR.
	type link struct {
		item      int
		issue, pr pgtype.UUID
	}
	seen := map[link]bool{}
	for _, pr := range prs {
		for _, i := range byClause[pr.ClauseID] {
			key := link{i, pr.IssueID, pr.ID}
			if !seen[key] {
				seen[key] = true
				items[i].History = append(items[i].History, pr)
			}
		}
	}
	return nil
}

// Resolve only explicit references, including page-qualified anchors. An
// unregistered key stays visible but cannot pull in another page's evidence.
type c4Catalog struct {
	pages   []db.ProjectBaselinePage
	clauses []db.ProjectBaselineClause
	refs    map[string]c4Clause
}

func (s *engineeringState) c4Catalog(ctx context.Context) (c4Catalog, error) {
	pages, err := s.q.LabrastroListBaselinePages(ctx, db.LabrastroListBaselinePagesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		return c4Catalog{}, err
	}
	rows, err := s.clauseRows(ctx)
	if err != nil {
		return c4Catalog{}, err
	}
	slugs := map[pgtype.UUID]string{}
	for _, p := range pages {
		slugs[p.ID] = p.Slug
	}
	refs := map[string]c4Clause{}
	for _, row := range rows {
		indexC4Clause(refs, slugs[row.PageID], row)
	}
	return c4Catalog{pages: pages, clauses: rows, refs: refs}, nil
}

func newC4Clause(page string, row db.ProjectBaselineClause) c4Clause {
	key := row.ClauseKey
	anchor := strings.TrimPrefix(key, row.PageID.String()+"#")
	return c4Clause{ID: row.ID, Key: key, Page: page, Anchor: anchor, Title: row.Title, Retired: row.Retired}
}

func indexC4Clause(refs map[string]c4Clause, page string, row db.ProjectBaselineClause) {
	c := newC4Clause(page, row)
	refs[row.ID.String()] = c
	var aliases []string
	switch row.ClauseKind {
	case "c4_element":
		aliases = []string{"element:" + page + "#" + c.Key}
	case "markdown_section":
		aliases = []string{c.Key, page + "#" + c.Anchor}
	}
	for _, alias := range aliases {
		prev := refs[alias]
		if row.Retired && prev.ID.Valid {
			continue
		}
		// Several deliveries can repeat a clause. Keep each distinct live
		// candidate when a qualified heading collides with an explicit key.
		entry := c
		entry.candidates = prev.candidates
		if prev.ID.Valid && !prev.Retired && !slices.Contains(prev.targets(), row.ID) {
			entry.candidates = append(prev.targets(), row.ID)
		}
		refs[alias] = entry
	}
}

func componentClauseKey(c c4.Component, ref string) string {
	key := strings.TrimSpace(ref)
	if strings.HasPrefix(key, "#") {
		return c.PageSlug + key
	}
	return key
}

func componentClause(c c4.Component, refs map[string]c4Clause, raw string) c4Clause {
	key := componentClauseKey(c, raw)
	clause := refs[key]
	if clause.ID.Valid && len(clause.candidates) == 0 {
		return clause
	}
	return c4Clause{Key: key, candidates: clause.candidates}
}

func componentItem(c c4.Component, refs map[string]c4Clause) c4ComponentItem {
	item := c4ComponentItem{Reference: c.Reference(), Clauses: []c4Clause{}, History: []db.ListC4ComponentPullRequestsRow{}}
	if clause, ok := refs["element:"+c.PageSlug+"#"+c.FQN]; ok {
		item.Clauses = append(item.Clauses, clause)
	}
	own := len(item.Clauses)
	for _, ref := range c.ClauseRefs {
		clause := componentClause(c, refs, ref)
		if !slices.ContainsFunc(item.Clauses, clause.matches) {
			item.Clauses = append(item.Clauses, clause)
		}
	}
	item.TestBindings = componentTests(c, item.Clauses[own:], refs)
	return item
}

// Resolve the whole declaration before intersecting it with a delivery.
// The element's own boundary tests stay on the component.
func componentTests(c c4.Component, declared []c4Clause, refs map[string]c4Clause) []c4.TestBinding {
	if c.TestBindings == nil && (len(declared) == 0 || !c.Contract && len(c.Tests) == 0) {
		return nil
	}
	var result []c4.TestBinding
	seen := map[c4.TestBinding]bool{}
	covered := make([]bool, len(declared))
	add := func(ref c4Clause, test, reason string) {
		if !ref.ID.Valid || ref.Retired {
			reason = cmp.Or(reason, "unresolved_test_clause")
		}
		if strings.TrimSpace(test) == "" {
			reason = cmp.Or(reason, "missing_test_entry")
		}
		b := c4.TestBinding{ClauseRef: ref.Key, Test: test, Reason: reason}
		if reason != "" {
			b.Recovery = `Declare a unique clause reference and full metadata.test entry on this component and list ["clause","test"] in metadata.testBindings.`
		}
		// An ambiguous reference can only produce gaps. The delivery
		// intersects these IDs with its targets before assessing coverage.
		for _, id := range ref.targets() {
			b.ClauseID = uuidToString(id)
			if !seen[b] {
				seen[b] = true
				result = append(result, b)
			}
		}
	}
	if c.TestBindings == nil && len(declared) == 1 && len(c.Tests) > 0 {
		for _, test := range c.Tests {
			add(declared[0], test, "")
		}
		return result
	}
	for _, b := range c.TestBindings {
		ref := componentClause(c, refs, b.ClauseRef)
		if i := slices.IndexFunc(declared, ref.matches); i >= 0 {
			covered[i] = true
			if !slices.Contains(c.Tests, b.Test) {
				b.Reason = cmp.Or(b.Reason, "undeclared_test_entry")
			}
			add(ref, b.Test, b.Reason)
			continue
		}

		reason := cmp.Or(b.Reason, "unresolved_test_clause")
		if b.ClauseRef != "" || len(declared) == 0 {
			add(ref, b.Test, reason)
		}
		// Known candidates localize the gap. Without any candidate, no
		// declared clause can prove its required set is complete.
		if ref.ID.Valid || len(ref.candidates) > 0 {
			continue
		}
		for i, owner := range declared {
			add(owner, b.Test, reason)
			if b.ClauseRef == "" {
				covered[i] = true // Already reported the missing pair as invalid.
			}
		}
	}
	for i, ref := range declared {
		if !covered[i] {
			add(ref, "", "missing_test_binding")
		}
	}
	return result
}

type c4Lookup struct {
	kind, value string
}

func (q c4Lookup) matches(item c4ComponentItem, refs map[string]c4Clause) bool {
	if q.value == "" || (q.kind == "" || q.kind == "component") && q.value == item.FQN {
		return true
	}
	if (q.kind == "" || q.kind == "path") && slices.Contains(item.Tests, q.value) {
		return true
	}
	if q.kind != "" && q.kind != "clause" {
		return false
	}
	ids := refs[q.value].targets()
	return slices.ContainsFunc(item.Clauses, func(cl c4Clause) bool {
		return q.value == cl.Key || cl.ID.Valid && slices.Contains(ids, cl.ID)
	}) || slices.ContainsFunc(item.TestBindings, func(b c4.TestBinding) bool {
		return b.ClauseID != "" && slices.Contains(ids, refs[b.ClauseID].ID)
	})
}

func (q c4Lookup) canBeName() bool {
	return q.kind == "component" || q.kind == "" && q.value != "" && q.value != "." && q.value != ".." && !strings.ContainsAny(q.value, "/\\#:")
}

func (q c4Lookup) pathOwner(idx c4.Ownership) (*c4.Component, error) {
	switch q.kind {
	case "path":
		return idx.OwnerOf(q.value)
	case "":
		return idx.SearchPath(q.value)
	default:
		return nil, nil
	}
}

func (s *engineeringState) lookupC4Components(ctx context.Context, catalog c4Catalog, page string, revision int32, q c4Lookup) ([]c4ComponentItem, error) {
	pages, refs := catalog.pages, catalog.refs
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
	idx, err := s.c4Ownership(ctx, pages, revision)
	if err != nil {
		return nil, err
	}
	items := []c4ComponentItem{}
	for _, c := range idx.Components {
		item := componentItem(c, refs)
		if q.matches(item, refs) {
			items = append(items, item)
		}
	}
	if len(items) == 0 && q.canBeName() {
		// A former name takes precedence over a same-named directory.
		items, err = s.formerC4Components(ctx, pages, revision, q.value, refs)
		if err != nil || len(items) > 0 {
			return items, err
		}
	}
	if len(items) == 0 && q.value != "" {
		owner, err := q.pathOwner(idx)
		if err != nil {
			return nil, baselineError(400, err.Error())
		}
		if owner != nil {
			items = append(items, componentItem(*owner, refs))
		}
	}
	stale := map[string][]*c4.Reference{}
	for i := range items {
		if items[i].Stale {
			id := items[i].PageID
			stale[id] = append(stale[id], &items[i].Reference)
		}
	}
	for _, p := range pages {
		if group := stale[p.ID.String()]; len(group) > 0 {
			if err := s.advanceC4(ctx, p, idx, group); err != nil {
				return nil, err
			}
		}
	}
	return items, nil
}

func (s *engineeringState) formerC4Components(ctx context.Context, pages []db.ProjectBaselinePage, revision int32, fqn string, refs map[string]c4Clause) ([]c4ComponentItem, error) {
	items := []c4ComponentItem{}
	for _, p := range pages {
		if revision != 0 && revision != p.LastRevisionNumber {
			continue
		}
		prev, err := s.lastC4Declaration(ctx, p, fqn)
		if err != nil {
			return nil, err
		}
		if prev == nil {
			continue
		}
		item := componentItem(*prev.Find(p.ID.String(), fqn), refs)
		if err := s.advanceC4(ctx, p, *prev, []*c4.Reference{&item.Reference}); err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, nil
}

func (s *engineeringState) c4Ownership(ctx context.Context, pages []db.ProjectBaselinePage, revision int32) (c4.Ownership, error) {
	var err error
	var current map[pgtype.UUID]db.ProjectBaselineRevision
	if revision == 0 {
		current, err = s.wikiCurrentRevisions(ctx, pages)
		if err != nil {
			return c4.Ownership{}, err
		}
	}
	var models []c4.C4CanvasModel
	for _, p := range pages {
		rev := current[p.CurrentRevisionID]
		if revision > 0 {
			rev, err = s.wikiRevisionByNumber(ctx, p.ID, revision)
			if err != nil {
				return c4.Ownership{}, err
			}
		}
		model, err := wikiC4Model(ctx, p, rev)
		if err != nil {
			return c4.Ownership{}, err
		}
		models = append(models, model)
	}
	idx, err := c4.NewOwnership(models...)
	if err != nil {
		return idx, baselineError(422, err.Error())
	}
	return idx, nil
}

// Only an unresolved name needs to look backwards. Never restore a retired
// directory mapping into the active path index.
func (s *engineeringState) lastC4Declaration(ctx context.Context, p db.ProjectBaselinePage, fqn string) (*c4.Ownership, error) {
	name := fqn[strings.LastIndexByte(fqn, '.')+1:]
	var previous c4.Revision
	for end := p.LastRevisionNumber - 1; end > 0; end -= 20 {
		rows, err := s.wikiWindow(ctx, p.ID, max(0, end-20), end)
		if err != nil {
			return nil, err
		}
		for _, rev := range slices.Backward(rows) {
			if !strings.Contains(rev.ContentMarkdown, name) || previous.SameSource(rev.ContentMarkdown) {
				continue
			}
			model, err := wikiC4Model(ctx, p, rev)
			if err != nil {
				return nil, err
			}
			previous = model.Revision
			idx, err := c4.NewOwnership(model)
			if err == nil && idx.Find(p.ID.String(), fqn) != nil {
				return &idx, nil
			}
		}
	}
	return nil, nil
}

func (s *engineeringState) advanceC4(ctx context.Context, page db.ProjectBaselinePage, before c4.Ownership, refs []*c4.Reference) error {
	previous := refs[0].Revision
	for start := refs[0].Number; start < page.LastRevisionNumber; start += 20 {
		rows, err := s.wikiWindow(ctx, page.ID, start, min(start+20, page.LastRevisionNumber))
		if err != nil {
			return err
		}
		for _, rev := range rows {
			if previous.SameSource(rev.ContentMarkdown) {
				for _, ref := range refs {
					if ref.Status == "active" {
						ref.LastVerified = rev.RevisionNumber
					}
				}
				continue
			}
			m, err := wikiC4Model(ctx, page, rev)
			if err != nil {
				return err
			}
			after, err := c4.NewOwnership(m)
			if err != nil {
				if m.Stale {
					continue
				}
				return baselineError(422, err.Error())
			}
			for _, ref := range refs {
				ref.Advance(before, after)
			}
			before = after
			previous = m.Revision
		}
	}
	return nil
}
