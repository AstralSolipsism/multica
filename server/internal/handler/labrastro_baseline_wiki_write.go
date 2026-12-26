package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// wikiWriteTarget loads the target page plus its current/base revisions and
// enforces the shared gates: a valid base number and, for most operations,
// that the page is not archived.
type wikiTarget struct {
	pages   []db.ProjectBaselinePage
	index   int
	current db.ProjectBaselineRevision
	base    db.ProjectBaselineRevision
	window  []db.ProjectBaselineRevision
}

func (s *engineeringState) wikiWriteTarget(ctx context.Context, w http.ResponseWriter, pageRef string, base int32, requireUnarchived bool) (*wikiTarget, bool) {
	pages, i, ok := s.wikiResolvePage(ctx, w, pageRef)
	if !ok {
		return nil, false
	}
	page := pages[i]
	current, err := s.wikiRevisionByNumber(ctx, page.ID, page.LastRevisionNumber)
	if err != nil {
		writeEngineeringError(w, err)
		return nil, false
	}
	if requireUnarchived && page.ArchivedAt.Valid {
		writeEngineeringError(w, baselineError(409, "baseline_page_archived"))
		return nil, false
	}
	if base < 1 || base > page.LastRevisionNumber || page.LastRevisionNumber-base > 20 {
		s.writeWikiConflict(w, current)
		return nil, false
	}
	baseRevision, err := s.wikiRevisionByNumber(ctx, page.ID, base)
	if err != nil {
		s.writeWikiConflict(w, current)
		return nil, false
	}
	window, err := s.wikiWindow(ctx, page.ID, base, page.LastRevisionNumber)
	if err != nil {
		writeEngineeringError(w, err)
		return nil, false
	}
	return &wikiTarget{pages: pages, index: i, current: current, base: baseRevision, window: window}, true
}

func (s *engineeringState) wikiCheckConflict(w http.ResponseWriter, target *wikiTarget, kind, section string) bool {
	conflict, err := engineering.WikiRevisionConflict(kind, target.base, target.current, target.window, section)
	if err != nil {
		writeEngineeringError(w, err)
		return false
	}
	if conflict {
		s.writeWikiConflict(w, target.current)
		return false
	}
	return true
}

type writeWikiContentRequest struct {
	clauseWriteOptions
	wikiMutationRequest
	BaseRevisionNumber *int32  `json:"base_revision_number"`
	ContentMarkdown    *string `json:"content_markdown"`
	Section            *string `json:"section"`
	DeleteSection      *string `json:"delete_section"`
}

func (h *Handler) LabrastroWriteWikiPageContent(w http.ResponseWriter, r *http.Request) {
	var req writeWikiContentRequest
	s, actor, source, ok := h.beginWikiMutation(w, r, &req, &req.wikiMutationRequest, func() bool {
		if req.BaseRevisionNumber == nil || *req.BaseRevisionNumber < 1 {
			writeErrorCode(w, 400, "invalid_request", "base_revision_number is required")
			return false
		}
		// Valid shapes: full-page content alone; section + its new content; or a
		// section deletion with no content.
		fullPage := req.ContentMarkdown != nil && req.Section == nil && req.DeleteSection == nil
		sectionWrite := req.ContentMarkdown != nil && req.Section != nil && req.DeleteSection == nil
		sectionDelete := req.ContentMarkdown == nil && req.DeleteSection != nil
		if !fullPage && !sectionWrite && !sectionDelete {
			writeErrorCode(w, 400, "invalid_request", "use content_markdown alone, section with content_markdown, or delete_section")
			return false
		}
		if req.Section != nil && strings.TrimSpace(*req.Section) == "" || req.DeleteSection != nil && strings.TrimSpace(*req.DeleteSection) == "" {
			writeErrorCode(w, 400, "invalid_request", "section must not be empty")
			return false
		}
		if req.ContentMarkdown != nil {
			if err := engineering.ValidateContent(*req.ContentMarkdown); err != nil {
				writeEngineeringError(w, err)
				return false
			}
		}
		return true
	})
	if !ok {
		return
	}
	defer s.tx.Rollback(r.Context())
	target, ok := s.wikiWriteTarget(r.Context(), w, chi.URLParam(r, "page"), *req.BaseRevisionNumber, true)
	if !ok {
		return
	}
	page := target.pages[target.index]
	rebased := page.LastRevisionNumber != *req.BaseRevisionNumber
	var content, summary string
	var err error
	if req.Section == nil && req.DeleteSection == nil {
		// Full-page writes rebase over pure structure changes.
		if !s.wikiCheckConflict(w, target, "content", "") {
			return
		}
		content = *req.ContentMarkdown
		summary = wikiSummary(firstNonNil(req.ChangeSummary), "整页更新")
	} else {
		query, deleting := "", false
		if req.DeleteSection != nil {
			query, deleting = *req.DeleteSection, true
		} else {
			query = *req.Section
		}
		if !s.wikiCheckConflict(w, target, "section", query) {
			return
		}
		replacement := ""
		if req.ContentMarkdown != nil {
			replacement = *req.ContentMarkdown
		}
		content, err = engineering.MergeSection(target.current.ContentMarkdown, query, replacement, deleting)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		if deleting {
			summary = wikiSummary(firstNonNil(req.ChangeSummary), "删除小节「"+query+"」")
		} else {
			summary = wikiSummary(firstNonNil(req.ChangeSummary), "更新小节「"+query+"」")
		}
	}
	s.clauseWrite = req.clauseWriteOptions
	revision, err := s.wikiInsertRevision(r.Context(), &page, "content", content, summary, target.base.ID, pgtype.UUID{}, source, actor)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err = s.tx.Commit(r.Context()); err != nil {
		writeEngineeringError(w, err)
		return
	}
	h.wikiChanged(s, actor, page, "content", revision.RevisionNumber)
	h.compileWikiSummary(page, revision)
	writeJSON(w, 200, map[string]any{"page": wikiPageJSON(page), "revision": wikiRevisionJSON(revision), "rebased": rebased})
}

type rollbackWikiPageRequest struct {
	wikiMutationRequest
	RevisionNumber     *int32 `json:"revision_number"`
	BaseRevisionNumber *int32 `json:"base_revision_number"`
	ContentOnly        bool   `json:"content_only"`
}

func (h *Handler) LabrastroRollbackWikiPage(w http.ResponseWriter, r *http.Request) {
	var req rollbackWikiPageRequest
	s, actor, source, ok := h.beginWikiMutation(w, r, &req, &req.wikiMutationRequest, func() bool {
		if req.RevisionNumber == nil || *req.RevisionNumber < 1 || req.BaseRevisionNumber == nil || *req.BaseRevisionNumber < 1 {
			writeErrorCode(w, 400, "invalid_request", "revision_number and base_revision_number are required")
			return false
		}
		return true
	})
	if !ok {
		return
	}
	defer s.tx.Rollback(r.Context())
	target, ok := s.wikiWriteTarget(r.Context(), w, chi.URLParam(r, "page"), *req.BaseRevisionNumber, false)
	if !ok {
		return
	}
	page := target.pages[target.index]
	if !s.wikiCheckConflict(w, target, "rollback", "") {
		return
	}
	restore, err := s.wikiRevisionByNumber(r.Context(), page.ID, *req.RevisionNumber)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	suffix := strconv.FormatInt(int64(restore.RevisionNumber), 10)
	if req.ContentOnly {
		if page.ArchivedAt.Valid {
			writeEngineeringError(w, baselineError(409, "baseline_page_archived"))
			return
		}
		summary := wikiSummary(firstNonNil(req.ChangeSummary), "仅回滚正文到 v"+suffix)
		revision, err := s.wikiInsertRevision(r.Context(), &page, "rollback", restore.ContentMarkdown, summary, target.base.ID, restore.ID, source, actor)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		if err = s.tx.Commit(r.Context()); err != nil {
			writeEngineeringError(w, err)
			return
		}
		h.wikiChanged(s, actor, page, "content", revision.RevisionNumber)
		h.compileWikiSummary(page, revision)
		writeJSON(w, 201, map[string]any{"page": wikiPageJSON(page), "revision": wikiRevisionJSON(revision)})
		return
	}
	// Full snapshot restore validates the tree invariants first.
	if restore.Slug != page.Slug {
		for j, other := range target.pages {
			if j != target.index && other.Slug == restore.Slug {
				writeEngineeringError(w, baselineError(409, "baseline_slug_taken"))
				return
			}
		}
	}
	if restore.ParentID.Valid {
		j := engineering.WikiTree(target.pages).IndexByID(restore.ParentID)
		if j < 0 || target.pages[j].ArchivedAt.Valid {
			writeEngineeringError(w, baselineError(409, "baseline_parent_archived"))
			return
		}
		if engineering.WikiTree(target.pages).IsDescendantOrSelf(page.ID, restore.ParentID) {
			writeEngineeringError(w, baselineError(409, "baseline_page_cycle"))
			return
		}
		if engineering.WikiTree(target.pages).Depth(restore.ParentID)+engineering.WikiTree(target.pages).SubtreeHeight(page.ID) > engineering.MaxWikiDepth {
			writeEngineeringError(w, baselineError(422, "baseline_tree_too_deep"))
			return
		}
	}
	oldParent := page.ParentID
	order, insertAt := engineering.WikiTree(target.pages).InsertAt(restore.ParentID, target.index, restore.Position)
	if oldParent != restore.ParentID {
		origin := engineering.WikiTree(target.pages).SiblingsExcept(oldParent, target.index)
		if err := s.wikiWritePositions(r.Context(), target.pages, origin); err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	page.Title, page.Slug, page.ParentID = restore.Title, restore.Slug, restore.ParentID
	target.pages[target.index] = page
	page.Position = insertAt
	page.ArchivedAt = pgtype.Timestamptz{} // a rollback always ends unarchived
	if err := s.q.LabrastroSetBaselinePage(r.Context(), db.LabrastroSetBaselinePageParams{
		WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: page.ID,
		ParentID: page.ParentID, Position: page.Position, ArchivedAt: page.ArchivedAt,
	}); err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err := s.q.LabrastroRenameBaselinePage(r.Context(), db.LabrastroRenameBaselinePageParams{
		WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: page.ID, Title: page.Title, Slug: page.Slug,
	}); err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err := s.wikiWritePositions(r.Context(), target.pages, order); err != nil {
		writeEngineeringError(w, err)
		return
	}
	summary := wikiSummary(firstNonNil(req.ChangeSummary), "回滚到 v"+suffix)
	revision, err := s.wikiInsertRevision(r.Context(), &page, "rollback", restore.ContentMarkdown, summary, target.base.ID, restore.ID, source, actor)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err = s.tx.Commit(r.Context()); err != nil {
		writeEngineeringError(w, err)
		return
	}
	h.wikiChanged(s, actor, page, "content", revision.RevisionNumber)
	h.compileWikiSummary(page, revision)
	writeJSON(w, 201, map[string]any{"page": wikiPageJSON(page), "revision": wikiRevisionJSON(revision)})
}

type createWikiPageRequest struct {
	wikiMutationRequest
	Title           string  `json:"title"`
	Slug            *string `json:"slug"`
	Parent          *string `json:"parent"`
	After           *string `json:"after"`
	ContentMarkdown *string `json:"content_markdown"`
}

func (h *Handler) LabrastroCreateWikiPage(w http.ResponseWriter, r *http.Request) {
	var req createWikiPageRequest
	content, slug := "", ""
	s, actor, source, ok := h.beginWikiMutation(w, r, &req, &req.wikiMutationRequest, func() bool {
		if !engineering.ValidWikiTitle(req.Title) {
			writeErrorCode(w, 400, "invalid_request", "title must be 1-200 characters without line breaks")
			return false
		}
		if req.ContentMarkdown != nil {
			content = *req.ContentMarkdown
		}
		if err := engineering.ValidateContent(content); err != nil {
			writeEngineeringError(w, err)
			return false
		}
		if req.Slug != nil {
			slug = *req.Slug
			if !engineering.ValidSlug(slug) {
				writeErrorCode(w, 400, "invalid_request", "slug must match ^[a-z0-9][a-z0-9_-]{0,62}$ and not be a UUID")
				return false
			}
		}
		return true
	})
	if !ok {
		return
	}
	defer s.tx.Rollback(r.Context())
	pages, err := s.q.LabrastroListBaselinePages(r.Context(), db.LabrastroListBaselinePagesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	var parent pgtype.UUID
	if req.Parent != nil && *req.Parent != "" && *req.Parent != "root" {
		i := engineering.WikiTree(pages).Resolve(*req.Parent)
		if i < 0 {
			writeEngineeringError(w, pgx.ErrNoRows)
			return
		}
		if pages[i].ArchivedAt.Valid {
			writeEngineeringError(w, baselineError(409, "baseline_parent_archived"))
			return
		}
		parent = pages[i].ID
	}
	if slug == "" {
		slug = engineering.WikiTree(pages).GenerateSlug()
	}
	for _, p := range pages {
		if p.Slug == slug {
			writeEngineeringError(w, baselineError(409, "baseline_slug_taken"))
			return
		}
	}
	visible := 0
	for _, p := range pages {
		if !p.ArchivedAt.Valid {
			visible++
		}
	}
	if visible >= engineering.MaxWikiPages {
		writeEngineeringError(w, baselineError(422, "baseline_tree_too_large"))
		return
	}
	siblings := engineering.WikiTree(pages).Siblings(parent)
	if len(siblings) >= engineering.MaxWikiSiblings {
		writeEngineeringError(w, baselineError(422, "baseline_tree_too_large"))
		return
	}
	if parent.Valid && engineering.WikiTree(pages).Depth(parent)+1 > engineering.MaxWikiDepth {
		writeEngineeringError(w, baselineError(422, "baseline_tree_too_deep"))
		return
	}
	order, insertAt := engineering.WikiTree(pages).InsertAfter(parent, len(pages), req.After)
	// The placeholder reserves the new index; its initial position is already
	// persisted by the insert below, so wikiWritePositions only updates siblings.
	pages = append(pages, db.ProjectBaselinePage{Position: insertAt})
	page, err := s.q.LabrastroCreateBaselinePage(r.Context(), db.LabrastroCreateBaselinePageParams{
		WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ParentID: parent,
		Slug: slug, Title: req.Title, Position: insertAt, CurrentRevisionID: wikiZeroUUID(),
		LastRevisionNumber: 0,
	})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	summary := wikiSummary(firstNonNil(req.ChangeSummary), "新建页面")
	revision, err := s.wikiInsertRevision(r.Context(), &page, "create", content, summary, pgtype.UUID{}, pgtype.UUID{}, source, actor)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err := s.wikiWritePositions(r.Context(), pages, order); err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err = s.tx.Commit(r.Context()); err != nil {
		writeEngineeringError(w, err)
		return
	}
	h.wikiChanged(s, actor, page, "tree", revision.RevisionNumber)
	h.compileWikiSummary(page, revision)
	writeJSON(w, 201, map[string]any{"page": wikiPageJSON(page), "revision": wikiRevisionJSON(revision)})
}

type patchWikiPageRequest struct {
	wikiMutationRequest
	BaseRevisionNumber *int32  `json:"base_revision_number"`
	Title              *string `json:"title"`
	Slug               *string `json:"slug"`
	// Parent keeps the raw JSON so absent, null (move to root) and a slug
	// stay distinguishable; the CLI sends null for --root.
	Parent json.RawMessage `json:"parent"`
	After  *string         `json:"after"`
}

// wikiParentFromRaw decodes the parent field: absent means "not moving",
// null or "root" mean the top level, anything else is a slug or UUID.
func wikiParentFromRaw(raw json.RawMessage) (string, bool, bool) {
	if len(raw) == 0 {
		return "", false, false
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "null" {
		return "", true, true
	}
	var slug string
	if err := json.Unmarshal(raw, &slug); err != nil {
		return "", false, false
	}
	if slug == "" || slug == "root" {
		return "", true, true
	}
	return slug, true, false
}

func (h *Handler) LabrastroPatchWikiPage(w http.ResponseWriter, r *http.Request) {
	var req patchWikiPageRequest
	s, actor, source, ok := h.beginWikiMutation(w, r, &req, &req.wikiMutationRequest, func() bool {
		if req.BaseRevisionNumber == nil || *req.BaseRevisionNumber < 1 {
			writeErrorCode(w, 400, "invalid_request", "base_revision_number is required")
			return false
		}
		renaming := req.Title != nil || req.Slug != nil
		moving := len(req.Parent) > 0 || req.After != nil
		if renaming && moving {
			writeErrorCode(w, 400, "invalid_request", "rename and move are separate operations; send one per request")
			return false
		}
		if !renaming && !moving {
			writeErrorCode(w, 400, "invalid_request", "nothing to change")
			return false
		}
		if req.Title != nil && !engineering.ValidWikiTitle(*req.Title) {
			writeErrorCode(w, 400, "invalid_request", "title must be 1-200 characters without line breaks")
			return false
		}
		if req.Slug != nil && !engineering.ValidSlug(*req.Slug) {
			writeErrorCode(w, 400, "invalid_request", "slug must match ^[a-z0-9][a-z0-9_-]{0,62}$ and not be a UUID")
			return false
		}
		return true
	})
	if !ok {
		return
	}
	defer s.tx.Rollback(r.Context())
	renaming := req.Title != nil || req.Slug != nil
	target, ok := s.wikiWriteTarget(r.Context(), w, chi.URLParam(r, "page"), *req.BaseRevisionNumber, true)
	if !ok {
		return
	}
	page := target.pages[target.index]
	rebased := page.LastRevisionNumber != *req.BaseRevisionNumber
	if renaming {
		if !s.wikiCheckConflict(w, target, "rename", "") {
			return
		}
		newTitle, newSlug := page.Title, page.Slug
		if req.Title != nil {
			newTitle = *req.Title
		}
		if req.Slug != nil {
			newSlug = *req.Slug
		}
		if newSlug != page.Slug {
			for j, other := range target.pages {
				if j != target.index && other.Slug == newSlug {
					writeEngineeringError(w, baselineError(409, "baseline_slug_taken"))
					return
				}
			}
		}
		oldTitle, oldSlug := page.Title, page.Slug
		if err := s.q.LabrastroRenameBaselinePage(r.Context(), db.LabrastroRenameBaselinePageParams{
			WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: page.ID, Title: newTitle, Slug: newSlug,
		}); err != nil {
			writeEngineeringError(w, err)
			return
		}
		page.Title, page.Slug = newTitle, newSlug
		defaultSummary := "改名「" + oldTitle + "」→「" + newTitle + "」"
		if oldTitle == newTitle {
			defaultSummary = "改 slug「" + oldSlug + "」→「" + newSlug + "」"
		} else if oldSlug != newSlug {
			defaultSummary += "（slug " + oldSlug + " → " + newSlug + "）"
		}
		revision, err := s.wikiInsertRevision(r.Context(), &page, "rename", target.current.ContentMarkdown, wikiSummary(firstNonNil(req.ChangeSummary), defaultSummary), target.base.ID, pgtype.UUID{}, source, actor)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		if err = s.tx.Commit(r.Context()); err != nil {
			writeEngineeringError(w, err)
			return
		}
		h.wikiChanged(s, actor, page, "tree", revision.RevisionNumber)
		writeJSON(w, 200, map[string]any{"page": wikiPageJSON(page), "revision": wikiRevisionJSON(revision), "rebased": rebased})
		return
	}

	if !s.wikiCheckConflict(w, target, "move", "") {
		return
	}
	var parent pgtype.UUID
	parentChanged := false
	parentSlug, parentPresent, parentIsRoot := wikiParentFromRaw(req.Parent)
	switch {
	case !parentPresent:
		parent = page.ParentID
	case parentIsRoot:
		parentChanged = page.ParentID.Valid
	default:
		j := engineering.WikiTree(target.pages).Resolve(parentSlug)
		if j < 0 {
			writeEngineeringError(w, pgx.ErrNoRows)
			return
		}
		newParent := target.pages[j]
		if newParent.ArchivedAt.Valid {
			writeEngineeringError(w, baselineError(409, "baseline_parent_archived"))
			return
		}
		if engineering.WikiTree(target.pages).IsDescendantOrSelf(page.ID, newParent.ID) {
			writeEngineeringError(w, baselineError(409, "baseline_page_cycle"))
			return
		}
		parent, parentChanged = newParent.ID, page.ParentID != newParent.ID
	}
	if parentChanged && parent.Valid && engineering.WikiTree(target.pages).Depth(parent)+engineering.WikiTree(target.pages).SubtreeHeight(page.ID) > engineering.MaxWikiDepth {
		writeEngineeringError(w, baselineError(422, "baseline_tree_too_deep"))
		return
	}
	siblings := engineering.WikiTree(target.pages).Siblings(parent)
	if parentChanged && len(siblings) >= engineering.MaxWikiSiblings {
		writeEngineeringError(w, baselineError(422, "baseline_tree_too_large"))
		return
	}
	order, insertAt := engineering.WikiTree(target.pages).InsertAfter(parent, target.index, req.After)
	// Reflow the origin sibling set when the parent changed (I3a); the moved
	// page leaves that set, so it is not part of the renumbered order.
	if parentChanged {
		origin := engineering.WikiTree(target.pages).SiblingsExcept(page.ParentID, target.index)
		if err := s.wikiWritePositions(r.Context(), target.pages, origin); err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	page.ParentID, page.Position = parent, insertAt
	target.pages[target.index] = page
	if err := s.q.LabrastroSetBaselinePage(r.Context(), db.LabrastroSetBaselinePageParams{
		WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: page.ID,
		ParentID: parent, Position: page.Position, ArchivedAt: page.ArchivedAt,
	}); err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err := s.wikiWritePositions(r.Context(), target.pages, order); err != nil {
		writeEngineeringError(w, err)
		return
	}
	summary := "调整顺序"
	if parentChanged {
		if parent.Valid {
			summary = "移动到「" + target.pages[engineering.WikiTree(target.pages).IndexByID(parent)].Title + "」下"
		} else {
			summary = "移动到顶层"
		}
	}
	revision, err := s.wikiInsertRevision(r.Context(), &page, "move", target.current.ContentMarkdown, wikiSummary(firstNonNil(req.ChangeSummary), summary), target.base.ID, pgtype.UUID{}, source, actor)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err = s.tx.Commit(r.Context()); err != nil {
		writeEngineeringError(w, err)
		return
	}
	h.wikiChanged(s, actor, page, "tree", revision.RevisionNumber)
	writeJSON(w, 200, map[string]any{"page": wikiPageJSON(page), "revision": wikiRevisionJSON(revision), "rebased": rebased})
}

type archiveWikiPageRequest struct {
	wikiMutationRequest
	BaseRevisionNumber *int32  `json:"base_revision_number"`
	Recursive          bool    `json:"recursive"`
	Parent             *string `json:"parent"`
}

func (h *Handler) LabrastroArchiveWikiPage(w http.ResponseWriter, r *http.Request) {
	h.wikiArchiveRestore(w, r, true)
}

func (h *Handler) LabrastroRestoreWikiPage(w http.ResponseWriter, r *http.Request) {
	h.wikiArchiveRestore(w, r, false)
}

func (h *Handler) wikiArchiveRestore(w http.ResponseWriter, r *http.Request, archiving bool) {
	var req archiveWikiPageRequest
	s, actor, source, ok := h.beginWikiMutation(w, r, &req, &req.wikiMutationRequest, func() bool {
		if req.BaseRevisionNumber == nil || *req.BaseRevisionNumber < 1 {
			writeErrorCode(w, 400, "invalid_request", "base_revision_number is required")
			return false
		}
		if req.Parent != nil && archiving {
			writeErrorCode(w, 400, "invalid_request", "parent only applies to restore")
			return false
		}
		return true
	})
	if !ok {
		return
	}
	defer s.tx.Rollback(r.Context())
	// Archive, restore and rollback are strict CAS: no rebase.
	target, ok := s.wikiWriteTarget(r.Context(), w, chi.URLParam(r, "page"), *req.BaseRevisionNumber, false)
	if !ok {
		return
	}
	page := target.pages[target.index]
	if archiving == page.ArchivedAt.Valid {
		writeEngineeringError(w, baselineError(409, "baseline_page_archived"))
		return
	}
	if archiving && !req.Recursive {
		for i := range target.pages {
			if target.pages[i].ParentID == page.ID && !target.pages[i].ArchivedAt.Valid {
				writeEngineeringError(w, baselineError(409, "baseline_page_has_children"))
				return
			}
		}
	}
	if !s.wikiCheckConflict(w, target, "archive", "") {
		return
	}
	// A restore may retarget the parent when the original one is archived.
	if !archiving && req.Parent != nil && *req.Parent != "" && *req.Parent != "root" {
		j := engineering.WikiTree(target.pages).Resolve(*req.Parent)
		if j < 0 {
			writeEngineeringError(w, pgx.ErrNoRows)
			return
		}
		if target.pages[j].ArchivedAt.Valid {
			writeEngineeringError(w, baselineError(409, "baseline_parent_archived"))
			return
		}
		if engineering.WikiTree(target.pages).IsDescendantOrSelf(page.ID, target.pages[j].ID) {
			writeEngineeringError(w, baselineError(409, "baseline_page_cycle"))
			return
		}
		newParent := target.pages[j].ID
		if newParent != page.ParentID {
			if siblings := engineering.WikiTree(target.pages).Siblings(newParent); len(siblings) >= engineering.MaxWikiSiblings {
				writeEngineeringError(w, baselineError(422, "baseline_tree_too_large"))
				return
			}
			if engineering.WikiTree(target.pages).Depth(newParent)+engineering.WikiTree(target.pages).SubtreeHeight(page.ID) > engineering.MaxWikiDepth {
				writeEngineeringError(w, baselineError(422, "baseline_tree_too_deep"))
				return
			}
			origin := engineering.WikiTree(target.pages).SiblingsExcept(page.ParentID, target.index)
			if err := s.wikiWritePositions(r.Context(), target.pages, origin); err != nil {
				writeEngineeringError(w, err)
				return
			}
			destination, position := engineering.WikiTree(target.pages).InsertAfter(newParent, target.index, nil)
			if err := s.wikiWritePositions(r.Context(), target.pages, destination); err != nil {
				writeEngineeringError(w, err)
				return
			}
			page.ParentID, page.Position = newParent, position
			target.pages[target.index] = page
		}
	} else if !archiving && page.ParentID.Valid {
		if j := engineering.WikiTree(target.pages).IndexByID(page.ParentID); j < 0 || target.pages[j].ArchivedAt.Valid {
			writeEngineeringError(w, baselineError(409, "baseline_parent_archived"))
			return
		}
	}
	var flips []int
	if archiving {
		flips = engineering.WikiTree(target.pages).ArchiveFlip(target.index, req.Recursive)
	} else {
		flips = engineering.WikiTree(target.pages).RestoreFlip(target.index, req.Recursive)
	}
	// Each flipped page snapshots its own current content.
	currents, err := s.wikiCurrentRevisions(r.Context(), target.pages)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	stamp := time.Now().UTC()
	results := make([]map[string]any, 0, len(flips))
	for _, i := range flips {
		p := &target.pages[i]
		if archiving {
			p.ArchivedAt = pgtype.Timestamptz{Time: stamp, Valid: true}
		} else {
			p.ArchivedAt = pgtype.Timestamptz{}
		}
		if err := s.q.LabrastroSetBaselinePage(r.Context(), db.LabrastroSetBaselinePageParams{
			WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: p.ID,
			ParentID: p.ParentID, Position: p.Position, ArchivedAt: p.ArchivedAt,
		}); err != nil {
			writeEngineeringError(w, err)
			return
		}
		content := ""
		if current, ok := currents[p.CurrentRevisionID]; ok {
			content = current.ContentMarkdown
		}
		kind, summary := "archive", "归档"
		if !archiving {
			kind, summary = "restore", "恢复"
		}
		baseID := pgtype.UUID{}
		if i == target.index {
			baseID = target.base.ID
		}
		revision, err := s.wikiInsertRevision(r.Context(), p, kind, content, wikiSummary(firstNonNil(req.ChangeSummary), summary), baseID, pgtype.UUID{}, source, actor)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		results = append(results, map[string]any{"page": wikiPageJSON(*p), "revision": wikiRevisionJSON(revision)})
	}
	if err = s.tx.Commit(r.Context()); err != nil {
		writeEngineeringError(w, err)
		return
	}
	for _, i := range flips {
		h.wikiChanged(s, actor, target.pages[i], "archive", target.pages[i].LastRevisionNumber)
	}
	writeJSON(w, 200, map[string]any{"pages": results})
}
