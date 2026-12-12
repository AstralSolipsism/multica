package handler

import (
	"context"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const wikiMentionedIssuesLimit = 100

var labrastroWikiIndexCache = engineering.NewWikiIndexCache(64)

type wikiTreeSection struct {
	Anchor string `json:"anchor"`
	Title  string `json:"title"`
	Level  int    `json:"level"`
}

type wikiTreeCurrent struct {
	Number        int32   `json:"number"`
	Kind          string  `json:"kind"`
	CreatedAt     string  `json:"created_at"`
	CreatedByType string  `json:"created_by_type"`
	CreatedByID   string  `json:"created_by_id"`
	ChangeSummary string  `json:"change_summary"`
	SourceIssueID *string `json:"source_issue_id"`
}

type wikiTreePage struct {
	wikiPageResponse
	Depth         int               `json:"depth"`
	Current       *wikiTreeCurrent  `json:"current,omitempty"`
	RevisionCount int               `json:"revision_count"`
	Sections      []wikiTreeSection `json:"sections"`
	Excerpt       *string           `json:"excerpt,omitempty"`
	Tags          []string          `json:"tags"`
	Aliases       []string          `json:"aliases"`
}

func (h *Handler) LabrastroWikiTree(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	sections := query.Get("sections")
	if sections != "" && sections != "true" && sections != "false" {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	includeInitial := query.Get("include_initial_page")
	if includeInitial != "" && includeInitial != "true" && includeInitial != "false" {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	initialPageParam := query.Get("initial_page")
	withSections := sections != "false"
	wantInitialPage := includeInitial == "true" || initialPageParam != ""

	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	if wantInitialPage {
		if err := s.wikiRequireEnabled(); err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	pages, err := s.q.LabrastroListBaselinePages(r.Context(), db.LabrastroListBaselinePagesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	out := make([]wikiTreePage, 0, len(pages))
	var cachedIdx *engineering.WikiIndex
	if len(pages) > 0 {
		revisions, err := s.wikiCurrentRevisionMeta(r.Context(), pages)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		counts, err := s.q.LabrastroCountBaselinePageRevisions(r.Context(), db.LabrastroCountBaselinePageRevisionsParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		if withSections {
			cachedIdx, err = s.cachedWikiIndex(r.Context(), pages)
			if err != nil {
				writeEngineeringError(w, err)
				return
			}
		}
		countByPage := map[pgtype.UUID]int32{}
		for _, row := range counts {
			countByPage[row.PageID] = row.RevisionCount
		}
		depthCache := map[pgtype.UUID]int{}
		for _, p := range pages {
			depth, cached := depthCache[p.ID]
			if !cached {
				depth = engineering.WikiTree(pages).Depth(p.ID)
				depthCache[p.ID] = depth
			}
			entry := wikiTreePage{wikiPageJSON(p), depth, nil, int(countByPage[p.ID]), []wikiTreeSection{}, nil, []string{}, []string{}}
			if current, ok := revisions[p.CurrentRevisionID]; ok {
				currentJSON := &wikiTreeCurrent{
					Number: current.RevisionNumber, Kind: current.RevisionKind,
					CreatedAt:     current.CreatedAt.Time.UTC().Format(time.RFC3339Nano),
					CreatedByType: current.CreatedByType, CreatedByID: uuidToString(current.CreatedByID),
					ChangeSummary: current.ChangeSummary,
				}
				if current.SourceIssueID.Valid {
					source := uuidToString(current.SourceIssueID)
					currentJSON.SourceIssueID = &source
				}
				entry.Current = currentJSON
				if withSections && !p.ArchivedAt.Valid && cachedIdx != nil {
					if at := cachedIdx.PageIndex(p.Slug); at >= 0 {
						entry.Tags, entry.Aliases = cachedIdx.Pages[at].Tags, cachedIdx.Pages[at].Aliases
					}
					if query.Get("excerpt") != "false" {
						excerpt := cachedIdx.ExcerptForSlug(p.Slug)
						entry.Excerpt = &excerpt
					}
					for _, heading := range cachedIdx.SectionsForSlug(p.Slug) {
						entry.Sections = append(entry.Sections, wikiTreeSection{heading.Anchor, heading.Title, heading.Level})
					}
				}
			}
			out = append(out, entry)
		}
	}
	payload := map[string]any{
		"pages":  out,
		"limits": map[string]int{"max_depth": engineering.MaxWikiDepth, "max_pages": engineering.MaxWikiPages},
	}
	if wantInitialPage && len(pages) > 0 {
		targetIdx := -1
		if initialPageParam != "" {
			targetIdx = engineering.WikiTree(pages).Resolve(initialPageParam)
		}
		if targetIdx < 0 {
			for i, p := range pages {
				if !p.ArchivedAt.Valid {
					targetIdx = i
					break
				}
			}
		}
		if targetIdx >= 0 {
			initialPayload, ok := h.buildWikiPageReadPayload(w, r, s, pages, targetIdx, 0, "", true, true, true, true, cachedIdx)
			if !ok {
				return
			}
			payload["initial_page"] = initialPayload
		}
	}
	writeJSON(w, 200, payload)
}

func (s *engineeringState) wikiContents(ctx context.Context) ([]engineering.WikiPageContent, error) {
	bodies, err := s.q.LabrastroListBaselinePageBodies(ctx, db.LabrastroListBaselinePageBodiesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		return nil, err
	}
	pages := make([]engineering.WikiPageContent, 0, len(bodies))
	for _, b := range bodies {
		pages = append(pages, engineering.WikiPageContent{Slug: b.Slug, Title: b.Title, Content: b.ContentMarkdown})
	}
	return pages, nil
}

// wikiBodiesMatchSnapshot verifies that the rows returned by LabrastroListBaselinePageBodies
// still match the active pages snapshot from which the cache key was hashed, preventing a
// concurrent write between the two queries from caching under a mismatched digest.
func wikiBodiesMatchSnapshot(pages []db.ProjectBaselinePage, bodies []db.LabrastroListBaselinePageBodiesRow) bool {
	j := 0
	for _, p := range pages {
		if p.ArchivedAt.Valid {
			continue
		}
		if j >= len(bodies) {
			return false
		}
		b := bodies[j]
		if b.PageID != p.ID || b.Slug != p.Slug || b.Title != p.Title || b.RevisionNumber != p.LastRevisionNumber {
			return false
		}
		j++
	}
	return j == len(bodies)
}

func (s *engineeringState) cachedWikiIndex(ctx context.Context, pages []db.ProjectBaselinePage) (*engineering.WikiIndex, error) {
	key := engineering.ComputeWikiIndexKey(s.project.WorkspaceID, s.project.ID, pages)
	if idx, ok := labrastroWikiIndexCache.Get(key); ok {
		return idx, nil
	}
	bodies, err := s.q.LabrastroListBaselinePageBodies(ctx, db.LabrastroListBaselinePageBodiesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		return nil, err
	}
	contents := make([]engineering.WikiPageContent, 0, len(bodies))
	for _, b := range bodies {
		contents = append(contents, engineering.WikiPageContent{Slug: b.Slug, Title: b.Title, Content: b.ContentMarkdown})
	}
	idx := engineering.NewWikiIndex(contents)
	idx.StripBodies()
	if wikiBodiesMatchSnapshot(pages, bodies) {
		labrastroWikiIndexCache.Put(key, idx)
	}
	return idx, nil
}

type wikiRelatedIssue struct {
	ID             string `json:"id"`
	Identifier     string `json:"identifier"`
	Title          string `json:"title"`
	Status         string `json:"status"`
	StatusCategory string `json:"status_category,omitempty"`
}

func (h *Handler) buildWikiPageReadPayload(
	w http.ResponseWriter,
	r *http.Request,
	s *engineeringState,
	pages []db.ProjectBaselinePage,
	pageIndex int,
	number int32,
	sectionParam string,
	wantsLinks, wantsBacklinks, wantsRelated, wantsMentioned bool,
	preloadedIndex *engineering.WikiIndex,
) (map[string]any, bool) {
	page := pages[pageIndex]
	var (
		revision db.ProjectBaselineRevision
		err      error
	)
	if number == 0 {
		revision, err = s.q.LabrastroGetBaselineRevision(r.Context(), db.LabrastroGetBaselineRevisionParams{
			WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: page.CurrentRevisionID,
		})
	} else {
		revision, err = s.wikiRevisionByNumber(r.Context(), page.ID, number)
	}
	if err != nil {
		writeEngineeringError(w, err)
		return nil, false
	}
	if r.URL.Query().Get("navigation") == "true" && number == 0 && sectionParam == "" && len(revision.ContentMarkdown) > 24576 && !page.ArchivedAt.Valid {
		index, err := s.cachedWikiIndex(r.Context(), pages)
		if err != nil {
			writeEngineeringError(w, err)
			return nil, false
		}
		m := h.enrichWikiMap(r.Context(), page, index.Map(page.Slug))
		return map[string]any{"navigation": wikiMapPage{wikiPageJSON(page), m, engineering.WikiTree(pages).Depth(page.ID)}}, true
	}
	response := map[string]any{"page": wikiPageJSON(page), "revision": wikiRevisionJSON(revision)}
	var selected []engineering.SectionSlice
	// Page artifacts: the body references them by bare filename, so the reader
	// (and `baseline lint`) resolves `src="..."` against this list. Metadata
	// only — the HTML body is fetched through /api/attachments/{id}/content.
	pageAttachments, err := s.q.ListAttachmentsByBaselinePage(r.Context(), db.ListAttachmentsByBaselinePageParams{
		BaselinePageID: page.ID,
		WorkspaceID:    s.project.WorkspaceID,
	})
	if err != nil {
		writeEngineeringError(w, err)
		return nil, false
	}
	attachments := make([]AttachmentResponse, 0, len(pageAttachments))
	ownFilenames := map[string]bool{}
	for _, att := range pageAttachments {
		ownFilenames[att.Filename] = true
		attachments = append(attachments, h.attachmentToResponse(att, attachmentURLModeFromRequest(r)))
	}
	missingFilenames := []string{}
	for _, filename := range engineering.ExtractAttachmentEmbedFilenames(revision.ContentMarkdown) {
		if !ownFilenames[filename] && len(missingFilenames) < 10 {
			missingFilenames = append(missingFilenames, filename)
		}
	}
	if len(missingFilenames) > 0 {
		crossPage, err := s.q.LabrastroListProjectAttachmentsByFilenames(r.Context(), db.LabrastroListProjectAttachmentsByFilenamesParams{
			WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, Filenames: missingFilenames,
		})
		if err != nil {
			writeEngineeringError(w, err)
			return nil, false
		}
		for _, att := range crossPage {
			attachments = append(attachments, h.attachmentToResponse(att, attachmentURLModeFromRequest(r)))
		}
	}
	response["attachments"] = attachments
	if sectionParam != "" {
		var slice engineering.Slice
		if revision.ID == page.CurrentRevisionID && !page.ArchivedAt.Valid {
			index, err := s.cachedWikiIndex(r.Context(), pages)
			if err != nil {
				writeEngineeringError(w, err)
				return nil, false
			}
			slice, err = index.ReadPageSections(page.Slug, revision.ContentMarkdown, r.URL.Query()["section"])
			if err != nil {
				writeEngineeringError(w, err)
				return nil, false
			}
			preloadedIndex = index
		} else {
			// Historical reads resolve the selected revision against the live project.
			contents, err := s.wikiContents(r.Context())
			if err != nil {
				writeEngineeringError(w, err)
				return nil, false
			}
			replaced := false
			for i, p := range contents {
				if p.Slug == page.Slug {
					contents[i].Content = revision.ContentMarkdown
					replaced = true
				}
			}
			if !replaced {
				contents = append(contents, engineering.WikiPageContent{Slug: page.Slug, Title: page.Title, Content: revision.ContentMarkdown})
			}
			slice, err = engineering.NewWikiIndex(contents).ReadPageSections(page.Slug, revision.ContentMarkdown, r.URL.Query()["section"])
			if err != nil {
				writeEngineeringError(w, err)
				return nil, false
			}
		}
		// Section reads must not echo the entire page again in revision metadata.
		metadata := wikiRevisionJSON(revision)
		metadata.ContentMarkdown = ""
		response["revision"] = metadata
		selected = slice.Sections
		response["sections"] = slice.Sections
		response["referenced_sections"] = slice.ReferencedSections
	} else {
		response["content_markdown"] = revision.ContentMarkdown
	}
	if wantsLinks || wantsBacklinks {
		index := preloadedIndex
		if index == nil {
			index, err = s.cachedWikiIndex(r.Context(), pages)
			if err != nil {
				writeEngineeringError(w, err)
				return nil, false
			}
		}
		at := index.PageIndex(page.Slug)
		if wantsLinks {
			links := []engineering.WikiLink{}
			if at >= 0 && revision.ID == page.CurrentRevisionID {
				links = index.LinksFor(at)
			} else if engineering.ValidateContent(revision.ContentMarkdown) == nil {
				for _, raw := range engineering.ExtractWikiLinks(revision.ContentMarkdown) {
					links = append(links, index.ResolveWikiLink(at, raw))
				}
			}
			response["links"] = links
		}
		if wantsBacklinks {
			response["backlinks"] = index.BacklinksFor(page.Slug)
		}
	}
	if wantsRelated || wantsMentioned {
		statusResolver := issuestatus.NewResolver(s.project.WorkspaceID)
		statusCategory := func(status string) string {
			if issuestatus.IsBuiltIn(status) {
				return status
			}
			return issuestatus.WireCategory(status, statusResolver.Category(r.Context(), h.issueStatusCatalog(), status))
		}
		relatedByNumber := map[int32]wikiRelatedIssue{}
		if wantsRelated {
			issues, err := s.q.LabrastroBaselineRelatedIssues(r.Context(), db.LabrastroBaselineRelatedIssuesParams{
				WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, PageID: page.ID,
			})
			if err != nil {
				writeEngineeringError(w, err)
				return nil, false
			}
			related := make([]wikiRelatedIssue, 0, len(issues))
			for _, issue := range issues {
				item := wikiRelatedIssue{
					ID:             uuidToString(issue.ID),
					Identifier:     s.issuePrefix + "-" + strconv.FormatInt(int64(issue.Number), 10),
					Title:          issue.Title,
					Status:         issue.Status,
					StatusCategory: statusCategory(issue.Status),
				}
				related = append(related, item)
				relatedByNumber[issue.Number] = item
			}
			response["related_issues"] = related
		}
		if wantsMentioned {
			numbers := engineering.ExtractIssueNumbers(revision.ContentMarkdown, s.issuePrefix, wikiMentionedIssuesLimit)
			mentioned := make([]wikiRelatedIssue, 0, len(numbers))
			missingNumbers := make([]int32, 0, len(numbers))
			for _, num := range numbers {
				if _, ok := relatedByNumber[num]; !ok {
					missingNumbers = append(missingNumbers, num)
				}
			}
			fetchedByNumber := map[int32]wikiRelatedIssue{}
			if len(missingNumbers) > 0 {
				hidden, ok := h.requestHiddenProjects(w, r, uuidToString(s.project.WorkspaceID))
				if !ok {
					return nil, false
				}
				rows, err := s.q.LabrastroListBaselineIssueSummariesByNumbers(r.Context(), db.LabrastroListBaselineIssueSummariesByNumbersParams{
					WorkspaceID: s.project.WorkspaceID,
					Numbers:     missingNumbers,
				})
				if err != nil {
					writeEngineeringError(w, err)
					return nil, false
				}
				for _, row := range rows {
					if !hidden.CanSeeProject(row.ProjectID) {
						continue
					}
					fetchedByNumber[row.Number] = wikiRelatedIssue{
						ID:             uuidToString(row.ID),
						Identifier:     s.issuePrefix + "-" + strconv.FormatInt(int64(row.Number), 10),
						Title:          row.Title,
						Status:         row.Status,
						StatusCategory: statusCategory(row.Status),
					}
				}
			}
			for _, num := range numbers {
				if item, ok := relatedByNumber[num]; ok {
					mentioned = append(mentioned, item)
				} else if item, ok := fetchedByNumber[num]; ok {
					mentioned = append(mentioned, item)
				}
			}
			response["mentioned_issues"] = mentioned
		}
	}
	if r.URL.Query().Get("context") == "true" {
		index := preloadedIndex
		if index == nil {
			index, err = s.cachedWikiIndex(r.Context(), pages)
			if err != nil {
				writeEngineeringError(w, err)
				return nil, false
			}
		}
		readContext, err := h.buildWikiContext(r.Context(), s, pages, page, revision.ContentMarkdown, selected, index)
		if err != nil {
			writeEngineeringError(w, err)
			return nil, false
		}
		response["context"] = readContext
	}
	return response, true
}

func (h *Handler) LabrastroReadWikiPage(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	revisionParam, sectionParam := query.Get("revision"), query.Get("section")
	var number int32
	if revisionParam != "" {
		n, err := strconv.ParseInt(revisionParam, 10, 32)
		if err != nil || n < 1 {
			writeEngineeringError(w, baselineError(400, "invalid_request"))
			return
		}
		number = int32(n)
	}
	with := strings.Split(query.Get("with"), ",")
	wants := func(name string) bool { return slices.Contains(with, name) }

	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	pages, i, ok := s.wikiResolvePage(r.Context(), w, chi.URLParam(r, "page"))
	if !ok {
		return
	}
	wantsRelated := wants("related_issues")
	wantsMentioned := wants("mentioned_issues") || wantsRelated
	response, ok := h.buildWikiPageReadPayload(w, r, s, pages, i, number, sectionParam, wants("links"), wants("backlinks"), wantsRelated, wantsMentioned, nil)
	if !ok {
		return
	}
	writeJSON(w, 200, response)
}

func wikiPagination(r *http.Request, maxLimit, defaultLimit int32) (int32, int32, string, error) {
	query := r.URL.Query()
	limit := defaultLimit
	if value := query.Get("limit"); value != "" {
		n, err := strconv.ParseInt(value, 10, 32)
		if err != nil || n < 1 {
			return 0, 0, "", baselineError(400, "invalid_request")
		}
		limit = min(int32(n), maxLimit)
	}
	before := int32(0)
	if value := query.Get("before"); value != "" {
		n, err := strconv.ParseInt(value, 10, 32)
		if err != nil || n < 1 {
			return 0, 0, "", baselineError(400, "invalid_request")
		}
		before = int32(n)
	}
	withContent := query.Get("with_content")
	if withContent != "" && withContent != "true" && withContent != "false" {
		return 0, 0, "", baselineError(400, "invalid_request")
	}
	return limit, before, withContent, nil
}

func (h *Handler) LabrastroWikiPageHistory(w http.ResponseWriter, r *http.Request) {
	limit, before, withContent, err := wikiPagination(r, 200, 50)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	pages, i, ok := s.wikiResolvePage(r.Context(), w, chi.URLParam(r, "page"))
	if !ok {
		return
	}
	if withContent != "false" {
		limit = min(limit, 20)
	}
	page := pages[i]
	var revisions []db.ProjectBaselineRevision
	if withContent == "false" {
		summaries, err := s.q.LabrastroListBaselineWikiRevisionSummaries(r.Context(), db.LabrastroListBaselineWikiRevisionSummariesParams{
			WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, PageID: page.ID,
			BeforeNumber: pgtype.Int4{Int32: before, Valid: before > 0}, PageLimit: limit + 1,
		})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		revisions = make([]db.ProjectBaselineRevision, 0, len(summaries))
		for _, row := range summaries {
			revisions = append(revisions, db.ProjectBaselineRevision{
				ID: row.ID, WorkspaceID: row.WorkspaceID, ProjectID: row.ProjectID,
				PageID: row.PageID, RevisionNumber: row.RevisionNumber, RevisionKind: row.RevisionKind,
				Title: row.Title, Slug: row.Slug, ParentID: row.ParentID, Position: row.Position,
				ArchivedAt: row.ArchivedAt, ContentMarkdown: row.ContentMarkdown,
				ChangeSummary: row.ChangeSummary, BaseRevisionID: row.BaseRevisionID,
				RestoredFromRevisionID: row.RestoredFromRevisionID, SourceIssueID: row.SourceIssueID,
				CreatedByType: row.CreatedByType, CreatedByID: row.CreatedByID,
				CreatedByTaskID: row.CreatedByTaskID, CreatedAt: row.CreatedAt,
			})
		}
	} else {
		revisions, err = s.q.LabrastroListBaselineWikiRevisions(r.Context(), db.LabrastroListBaselineWikiRevisionsParams{
			WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, PageID: page.ID,
			BeforeNumber: pgtype.Int4{Int32: before, Valid: before > 0}, PageLimit: limit + 1,
		})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	more := len(revisions) > int(limit)
	if more {
		revisions = revisions[:limit]
	}
	out := make([]wikiRevisionResponse, 0, len(revisions))
	for _, revision := range revisions {
		out = append(out, wikiRevisionJSON(revision))
	}
	var nextBefore *int32
	if more {
		n := revisions[len(revisions)-1].RevisionNumber
		nextBefore = &n
	}
	writeJSON(w, 200, map[string]any{"revisions": out, "has_more": more, "next_before": nextBefore})
}

func (h *Handler) LabrastroWikiPageRevision(w http.ResponseWriter, r *http.Request) {
	n, err := strconv.ParseInt(chi.URLParam(r, "n"), 10, 32)
	if err != nil || n < 1 {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	pages, i, ok := s.wikiResolvePage(r.Context(), w, chi.URLParam(r, "page"))
	if !ok {
		return
	}
	revision, err := s.wikiRevisionByNumber(r.Context(), pages[i].ID, int32(n))
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"page": wikiPageJSON(pages[i]), "revision": wikiRevisionJSON(revision)})
}

func (h *Handler) LabrastroWikiPageDiff(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	number := func(key string) (int32, bool) {
		value := query.Get(key)
		if value == "" {
			return 0, true
		}
		n, err := strconv.ParseInt(value, 10, 32)
		if err != nil || n < 1 {
			return 0, false
		}
		return int32(n), true
	}
	from, ok := number("from")
	if !ok {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	to, ok := number("to")
	if !ok {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	if from == 0 {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	pages, i, ok := s.wikiResolvePage(r.Context(), w, chi.URLParam(r, "page"))
	if !ok {
		return
	}
	page := pages[i]
	if to == 0 {
		to = page.LastRevisionNumber
	}
	old, err := s.wikiRevisionByNumber(r.Context(), page.ID, from)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	next, err := s.wikiRevisionByNumber(r.Context(), page.ID, to)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	structure := engineering.WikiStructureDiff(pages, old, next)
	sections, err := engineering.Compute(old.ContentMarkdown, next.ContentMarkdown, from)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"structure": structure, "sections": sections})
}

func (h *Handler) LabrastroWikiActivity(w http.ResponseWriter, r *http.Request) {
	limit := int32(20)
	if value := r.URL.Query().Get("limit"); value != "" {
		n, err := strconv.ParseInt(value, 10, 32)
		if err != nil || n < 1 || n > 50 {
			writeEngineeringError(w, baselineError(400, "invalid_request"))
			return
		}
		limit = int32(n)
	}
	before := pgtype.Timestamptz{}
	if value := r.URL.Query().Get("before"); value != "" {
		at, err := time.Parse(time.RFC3339Nano, value)
		if err != nil {
			writeEngineeringError(w, baselineError(400, "invalid_request"))
			return
		}
		before = pgtype.Timestamptz{Time: at, Valid: true}
	}
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	rows, err := s.q.LabrastroBaselineActivity(r.Context(), db.LabrastroBaselineActivityParams{
		WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, BeforeTime: before, PageLimit: limit,
	})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	items := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		item := map[string]any{
			"page_id": uuidToString(row.PageID), "slug": row.Slug, "title": row.Title,
			"kind": row.RevisionKind, "number": row.RevisionNumber,
			"created_at":      row.CreatedAt.Time.UTC().Format(time.RFC3339Nano),
			"created_by_type": row.CreatedByType, "created_by_id": uuidToString(row.CreatedByID),
			"change_summary": row.ChangeSummary,
		}
		if row.SourceIssueID.Valid {
			item["source_issue_id"] = uuidToString(row.SourceIssueID)
		}
		items = append(items, item)
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

func (h *Handler) LabrastroWikiSearch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	limit := int32(20)
	if value := r.URL.Query().Get("limit"); value != "" {
		n, err := strconv.ParseInt(value, 10, 32)
		if err != nil || n < 1 || n > 50 {
			writeEngineeringError(w, baselineError(400, "invalid_request"))
			return
		}
		limit = int32(n)
	}
	if n := utf8.RuneCountInString(q); n < 1 || n > 100 {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	rows, err := s.q.LabrastroSearchBaselinePages(r.Context(), db.LabrastroSearchBaselinePagesParams{
		WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, Query: strings.ToLower(q), PageLimit: limit,
	})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	hits := make([]engineering.SearchHit, 0, len(rows))
	for _, row := range rows {
		match := "body"
		if strings.Contains(strings.ToLower(row.Title), strings.ToLower(q)) {
			match = "title"
		} else if headings, err := engineering.Index(row.ContentMarkdown); err == nil {
			for _, heading := range headings {
				if strings.Contains(strings.ToLower(heading.Title), strings.ToLower(q)) {
					match = "section"
					break
				}
			}
		}
		hits = append(hits, engineering.SearchSnippet(uuidToString(row.PageID), row.Slug, row.Title, row.ContentMarkdown, q, match))
	}
	writeJSON(w, 200, map[string]any{"results": hits})
}

func (h *Handler) LabrastroWikiPageBacklinks(w http.ResponseWriter, r *http.Request) {
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	pages, err := s.q.LabrastroListBaselinePages(r.Context(), db.LabrastroListBaselinePagesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	index, err := s.cachedWikiIndex(r.Context(), pages)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	slug := chi.URLParam(r, "page")
	if id, err := wikiUUID(slug); err == nil {
		if i := engineering.WikiTree(pages).IndexByID(id); i >= 0 {
			slug = pages[i].Slug
		}
	}
	writeJSON(w, 200, map[string]any{"backlinks": index.BacklinksFor(slug)})
}
