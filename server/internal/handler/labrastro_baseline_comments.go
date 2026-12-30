package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/issueworkflow"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type wikiCommentResponse struct {
	ID           string  `json:"id"`
	Body         string  `json:"body_markdown"`
	AuthorType   string  `json:"author_type"`
	AuthorID     string  `json:"author_id"`
	AuthorTaskID *string `json:"author_task_id,omitempty"`
	CreatedAt    string  `json:"created_at"`
	EditedAt     *string `json:"edited_at,omitempty"`
}

type wikiThreadResponse struct {
	ID             string                      `json:"id"`
	PageID         string                      `json:"page_id"`
	Anchor         engineering.CommentSelector `json:"anchor"`
	AnchorState    string                      `json:"anchor_state"`
	Location       engineering.CommentLocation `json:"location"`
	IssueID        *string                     `json:"issue_id,omitempty"`
	Identifier     string                      `json:"identifier,omitempty"`
	ResolvedAt     *string                     `json:"resolved_at,omitempty"`
	ResolvedByType *string                     `json:"resolved_by_type,omitempty"`
	ResolvedByID   *string                     `json:"resolved_by_id,omitempty"`
	CreatedAt      string                      `json:"created_at"`
	UpdatedAt      string                      `json:"updated_at"`
	Comments       []wikiCommentResponse       `json:"comments"`
	Section        *engineering.CommentSection `json:"section,omitempty"`
}

func wikiCommentJSON(c db.ProjectBaselineComment) wikiCommentResponse {
	return wikiCommentResponse{uuidToString(c.ID), c.BodyMarkdown, c.AuthorType, uuidToString(c.AuthorID), uuidToPtr(c.AuthorTaskID), c.CreatedAt.Time.UTC().Format(time.RFC3339Nano), wikiCommentTime(c.EditedAt)}
}
func wikiCommentTime(t pgtype.Timestamptz) *string {
	if !t.Valid {
		return nil
	}
	s := t.Time.UTC().Format(time.RFC3339Nano)
	return &s
}
func wikiThreadSelector(t db.ProjectBaselineThread) engineering.CommentSelector {
	a := engineering.CommentSelector{Kind: t.AnchorKind, SectionAnchor: t.SectionAnchor, SectionTitle: t.SectionTitle, Exact: t.QuoteExact, Prefix: t.QuotePrefix, Suffix: t.QuoteSuffix, RevisionNumber: t.AnchorRevisionNumber.Int32}
	if t.QuoteStart.Valid {
		n := int(t.QuoteStart.Int32)
		a.Start = &n
	}
	return a
}

func (s *engineeringState) wikiCommentPage(ctx context.Context, ref string) (db.ProjectBaselinePage, db.ProjectBaselineRevision, error) {
	pages, err := s.q.LabrastroListBaselinePages(ctx, db.LabrastroListBaselinePagesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		return db.ProjectBaselinePage{}, db.ProjectBaselineRevision{}, err
	}
	i := wikiPageRef(pages, ref)
	if i < 0 {
		return db.ProjectBaselinePage{}, db.ProjectBaselineRevision{}, pgx.ErrNoRows
	}
	p := pages[i]
	r, err := s.wikiRevisionByNumber(ctx, p.ID, p.LastRevisionNumber)
	return p, r, err
}

func (s *engineeringState) wikiThreadsJSON(ctx context.Context, threads []db.ProjectBaselineThread, revision db.ProjectBaselineRevision, withSection bool) ([]wikiThreadResponse, error) {
	ids := make([]pgtype.UUID, 0, len(threads))
	for _, t := range threads {
		ids = append(ids, t.ID)
	}
	comments, err := s.q.LabrastroListBaselineComments(ctx, db.LabrastroListBaselineCommentsParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ThreadIds: ids})
	if err != nil {
		return nil, err
	}
	grouped := map[pgtype.UUID][]wikiCommentResponse{}
	for _, c := range comments {
		grouped[c.ThreadID] = append(grouped[c.ThreadID], wikiCommentJSON(c))
	}
	sections := engineering.CommentSections(revision.ContentMarkdown)
	out := make([]wikiThreadResponse, 0, len(threads))
	for _, t := range threads {
		a := wikiThreadSelector(t)
		location := engineering.LocateComment(sections, a)
		c := grouped[t.ID]
		if c == nil {
			c = []wikiCommentResponse{}
		}
		item := wikiThreadResponse{ID: uuidToString(t.ID), PageID: uuidToString(t.PageID), Anchor: a, AnchorState: location.State, Location: location, IssueID: uuidToPtr(t.IssueID), ResolvedAt: wikiCommentTime(t.ResolvedAt), ResolvedByID: uuidToPtr(t.ResolvedByID), CreatedAt: t.CreatedAt.Time.UTC().Format(time.RFC3339Nano), UpdatedAt: t.UpdatedAt.Time.UTC().Format(time.RFC3339Nano), Comments: c}
		if t.ResolvedByType.Valid {
			kind := t.ResolvedByType.String
			item.ResolvedByType = &kind
		}
		if t.IssueID.Valid {
			issue, e := s.q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{WorkspaceID: s.project.WorkspaceID, ID: t.IssueID})
			if e == nil && issue.ProjectID == s.project.ID {
				item.Identifier = fmt.Sprintf("%s-%d", s.issuePrefix, issue.Number)
			}
		}
		if withSection {
			for _, section := range sections {
				if section.Anchor == location.SectionAnchor {
					item.Section = &section
					break
				}
			}
		}
		out = append(out, item)
	}
	return out, nil
}

func (h *Handler) LabrastroWikiThreads(w http.ResponseWriter, r *http.Request) {
	state, ok := wikiThreadState(w, r)
	if !ok {
		return
	}
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	page, rev, err := s.wikiCommentPage(r.Context(), chi.URLParam(r, "page"))
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	threads, err := s.q.LabrastroListBaselineThreads(r.Context(), db.LabrastroListBaselineThreadsParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, PageID: page.ID})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	filtered := []db.ProjectBaselineThread{}
	for _, t := range threads {
		if state == "all" || (state == "resolved") == t.ResolvedAt.Valid {
			filtered = append(filtered, t)
		}
	}
	out, err := s.wikiThreadsJSON(r.Context(), filtered, rev, false)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"threads": out})
}

func (h *Handler) LabrastroWikiThread(w http.ResponseWriter, r *http.Request) {
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "thread"), "thread")
	if !ok {
		return
	}
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	thread, err := s.q.LabrastroGetBaselineThread(r.Context(), db.LabrastroGetBaselineThreadParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: id})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	_, rev, err := s.wikiCommentPage(r.Context(), uuidToString(thread.PageID))
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	out, err := s.wikiThreadsJSON(r.Context(), []db.ProjectBaselineThread{thread}, rev, r.URL.Query().Get("with_section") == "true")
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"thread": out[0]})
}

func wikiThreadState(w http.ResponseWriter, r *http.Request) (string, bool) {
	state := r.URL.Query().Get("state")
	switch state {
	case "":
		return "open", true
	case "open", "resolved", "all":
		return state, true
	default:
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return "", false
	}
}

type wikiIssueThreadRef struct {
	ThreadID      string  `json:"thread_id"`
	IssueID       string  `json:"issue_id"`
	PageID        string  `json:"page_id"`
	PageSlug      string  `json:"page_slug"`
	PageTitle     string  `json:"page_title"`
	AnchorKind    string  `json:"anchor_kind"`
	SectionAnchor string  `json:"section_anchor"`
	SectionTitle  string  `json:"section_title"`
	QuoteExact    string  `json:"quote_exact"`
	AnchorState   string  `json:"anchor_state"`
	ResolvedAt    *string `json:"resolved_at"`
	UpdatedAt     string  `json:"updated_at"`
}

func (h *Handler) LabrastroWikiIssueThreads(w http.ResponseWriter, r *http.Request) {
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	items := []wikiIssueThreadRef{}
	if !s.config.Enabled {
		writeJSON(w, 200, map[string]any{"items": items})
		return
	}
	state, ok := wikiThreadState(w, r)
	if !ok {
		return
	}
	var issue pgtype.UUID
	if r.URL.Query().Has("issue_id") {
		issue, ok = parseUUIDOrBadRequest(w, r.URL.Query().Get("issue_id"), "issue_id")
		if !ok {
			return
		}
	}
	rows, err := s.q.LabrastroListBaselineIssueThreads(r.Context(), db.LabrastroListBaselineIssueThreadsParams{
		WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, IssueID: issue, State: state,
	})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	type timedIssueRef struct {
		ref wikiIssueThreadRef
		at  time.Time
	}
	var merged []timedIssueRef
	openThreadPairs := make(map[[2]pgtype.UUID]bool)
	if len(rows) > 0 {
		// Fetch each matching snapshot once even when several threads share it.
		seen := make(map[pgtype.UUID]bool)
		var revisionIDs []pgtype.UUID
		for _, row := range rows {
			if !seen[row.CurrentRevisionID] {
				seen[row.CurrentRevisionID] = true
				revisionIDs = append(revisionIDs, row.CurrentRevisionID)
			}
		}
		revisions, err := s.q.LabrastroListBaselineRevisionsByID(r.Context(), db.LabrastroListBaselineRevisionsByIDParams{
			WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, Ids: revisionIDs,
		})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		byRevision := make(map[pgtype.UUID][]engineering.CommentSection, len(revisions))
		for _, rev := range revisions {
			byRevision[rev.ID] = engineering.CommentSections(rev.ContentMarkdown)
		}
		for _, row := range rows {
			t := row.ProjectBaselineThread
			if !t.ResolvedAt.Valid {
				openThreadPairs[[2]pgtype.UUID{t.IssueID, t.PageID}] = true
			}
			sections := byRevision[row.CurrentRevisionID]
			location := engineering.LocateComment(sections, wikiThreadSelector(t))
			title := t.SectionTitle
			for _, section := range sections {
				if section.Anchor == location.SectionAnchor {
					title = section.Title
					break
				}
			}
			merged = append(merged, timedIssueRef{
				ref: wikiIssueThreadRef{
					ThreadID: uuidToString(t.ID), IssueID: uuidToString(t.IssueID), PageID: uuidToString(t.PageID),
					PageSlug: row.PageSlug, PageTitle: row.PageTitle, AnchorKind: t.AnchorKind,
					SectionAnchor: location.SectionAnchor, SectionTitle: title, QuoteExact: t.QuoteExact,
					AnchorState: location.State, ResolvedAt: wikiCommentTime(t.ResolvedAt),
					UpdatedAt: t.UpdatedAt.Time.UTC().Format(time.RFC3339Nano),
				},
				at: t.UpdatedAt.Time.UTC(),
			})
		}
	}
	if state == "open" || state == "all" {
		revRows, err := s.q.LabrastroListBaselineIssueRevisions(r.Context(), db.LabrastroListBaselineIssueRevisionsParams{
			WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, IssueID: issue,
		})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		for _, revRow := range revRows {
			if openThreadPairs[[2]pgtype.UUID{revRow.IssueID, revRow.PageID}] {
				continue
			}
			merged = append(merged, timedIssueRef{
				ref: wikiIssueThreadRef{
					ThreadID: "", IssueID: uuidToString(revRow.IssueID), PageID: uuidToString(revRow.PageID),
					PageSlug: revRow.PageSlug, PageTitle: revRow.PageTitle, AnchorKind: "section",
					SectionAnchor: "", SectionTitle: "", QuoteExact: revRow.ChangeSummary,
					AnchorState: "anchored", ResolvedAt: nil,
					UpdatedAt: revRow.UpdatedAt.Time.UTC().Format(time.RFC3339Nano),
				},
				at: revRow.UpdatedAt.Time.UTC(),
			})
		}
	}
	sort.SliceStable(merged, func(i, j int) bool {
		if !merged[i].at.Equal(merged[j].at) {
			return merged[i].at.After(merged[j].at)
		}
		if merged[i].ref.PageID != merged[j].ref.PageID {
			return merged[i].ref.PageID < merged[j].ref.PageID
		}
		return merged[i].ref.ThreadID < merged[j].ref.ThreadID
	})
	for _, entry := range merged {
		items = append(items, entry.ref)
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

func (s *engineeringState) wikiValidateThreadIssue(ctx context.Context, id pgtype.UUID) error {
	issue, err := s.q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{WorkspaceID: s.project.WorkspaceID, ID: id})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && issue.ProjectID != s.project.ID) {
		return &engineeringError{422, "baseline_issue_project_mismatch", "issue must belong to this project"}
	}
	return err
}

func (h *Handler) LabrastroBindWikiThreadIssue(w http.ResponseWriter, r *http.Request) {
	actor, err := engineeringActor(r)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "thread"), "thread")
	if !ok {
		return
	}
	var input struct {
		IssueID json.RawMessage `json:"issue_id"`
	}
	var value *string
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 32768)).Decode(&input) != nil || json.Unmarshal(input.IssueID, &value) != nil {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	issue, ok := wikiOptionalUUID(w, value, "issue_id")
	if !ok {
		return
	}
	s, ok := h.engineeringState(w, r, true)
	if !ok {
		return
	}
	ctx := r.Context()
	defer s.tx.Rollback(ctx)
	if err := s.wikiRequireEnabled(); err != nil {
		writeEngineeringError(w, err)
		return
	}
	ws, project := s.project.WorkspaceID, s.project.ID
	key := db.LabrastroGetBaselineThreadParams{WorkspaceID: ws, ProjectID: project, ID: id}
	thread, err := s.q.LabrastroLockBaselineThread(ctx, db.LabrastroLockBaselineThreadParams(key))
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	page, revision, err := s.wikiCommentPage(ctx, uuidToString(thread.PageID))
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if page.ArchivedAt.Valid {
		writeEngineeringError(w, baselineError(409, "baseline_page_archived"))
		return
	}
	if issue.Valid {
		if err := s.wikiValidateThreadIssue(ctx, issue); err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	if err := s.q.LabrastroBindBaselineThread(ctx, db.LabrastroBindBaselineThreadParams{WorkspaceID: ws, ProjectID: project, ID: id, IssueID: issue}); err != nil {
		writeEngineeringError(w, err)
		return
	}
	if !issue.Valid {
		if err := s.q.LabrastroDeleteEmptyBaselineThread(ctx, db.LabrastroDeleteEmptyBaselineThreadParams(key)); err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	if err := s.q.LabrastroTouchBaselineThread(ctx, db.LabrastroTouchBaselineThreadParams(key)); err != nil {
		writeEngineeringError(w, err)
		return
	}
	var response *wikiThreadResponse
	updated, err := s.q.LabrastroGetBaselineThread(ctx, key)
	if err == nil {
		items, err := s.wikiThreadsJSON(ctx, []db.ProjectBaselineThread{updated}, revision, false)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		response = &items[0]
	} else if !errors.Is(err, pgx.ErrNoRows) {
		writeEngineeringError(w, err)
		return
	}
	if err := s.tx.Commit(ctx); err != nil {
		writeEngineeringError(w, err)
		return
	}
	h.wikiCommentChanged(thread, actor)
	writeJSON(w, 200, map[string]any{"thread": response, "deleted": response == nil})
}

type wikiCommentInput struct {
	Anchor         *engineering.CommentSelector `json:"anchor"`
	Quote          string                       `json:"quote"`
	Section        string                       `json:"section"`
	Body           string                       `json:"body_markdown"`
	CarrierIssueID *string                      `json:"carrier_issue_id"`
}

func validWikiCommentBody(body string) bool {
	n := utf8.RuneCountInString(body)
	return utf8.ValidString(body) && !strings.ContainsRune(body, 0) && strings.TrimSpace(body) != "" && n <= 4000
}
func validWikiCommentAnchor(a engineering.CommentSelector) bool {
	return (a.Kind == "text" || a.Kind == "section") && a.SectionAnchor != "" && utf8.RuneCountInString(a.SectionAnchor) <= 300 && utf8.RuneCountInString(a.Exact) <= 500 && utf8.RuneCountInString(a.Prefix) <= 64 && utf8.RuneCountInString(a.Suffix) <= 64 && (a.Kind != "text" || strings.TrimSpace(a.Exact) != "") && (a.Start == nil || (*a.Start >= 0 && *a.Start <= 131072))
}

func (h *Handler) LabrastroCreateWikiThread(w http.ResponseWriter, r *http.Request) {
	h.writeWikiComment(w, r, true)
}
func (h *Handler) LabrastroReplyWikiThread(w http.ResponseWriter, r *http.Request) {
	h.writeWikiComment(w, r, false)
}

func (h *Handler) writeWikiComment(w http.ResponseWriter, r *http.Request, create bool) {
	actor, err := engineeringActor(r)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	var input wikiCommentInput
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 32768)).Decode(&input) != nil {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	pureBinding := create && input.CarrierIssueID != nil && strings.TrimSpace(input.Body) == ""
	if !pureBinding && !validWikiCommentBody(input.Body) {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	s, ok := h.engineeringState(w, r, true)
	if !ok {
		return
	}
	defer s.tx.Rollback(r.Context())
	if err := s.wikiRequireEnabled(); err != nil {
		writeEngineeringError(w, err)
		return
	}
	var thread db.ProjectBaselineThread
	ref := chi.URLParam(r, "page")
	if !create {
		id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "thread"), "thread")
		if !ok {
			return
		}
		thread, err = s.q.LabrastroGetBaselineThread(r.Context(), db.LabrastroGetBaselineThreadParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: id})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		ref = uuidToString(thread.PageID)
	}
	page, rev, err := s.wikiCommentPage(r.Context(), ref)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if page.ArchivedAt.Valid {
		writeEngineeringError(w, baselineError(409, "baseline_page_archived"))
		return
	}
	if create {
		threads, e := s.q.LabrastroListBaselineThreads(r.Context(), db.LabrastroListBaselineThreadsParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, PageID: page.ID})
		if e != nil {
			writeEngineeringError(w, e)
			return
		}
		var anchor engineering.CommentSelector
		if input.Anchor == nil {
			if input.Quote == "" && input.Section == "" {
				writeEngineeringError(w, baselineError(400, "invalid_request"))
				return
			}
			anchor, err = engineering.CompleteCommentQuote(engineering.CommentSections(rev.ContentMarkdown), input.Section, input.Quote, rev.RevisionNumber)
		} else {
			anchor = *input.Anchor
			if anchor.RevisionNumber == 0 {
				anchor.RevisionNumber = rev.RevisionNumber
			}
			snapshot := rev
			if anchor.RevisionNumber != rev.RevisionNumber {
				snapshot, err = s.wikiRevisionByNumber(r.Context(), page.ID, anchor.RevisionNumber)
			}
			if err == nil {
				sections := engineering.CommentSections(snapshot.ContentMarkdown)
				loc := engineering.LocateComment(sections, anchor)
				if loc.State != "anchored" {
					err = baselineError(422, "baseline_quote_not_found")
				} else {
					for _, section := range sections {
						if section.Anchor == anchor.SectionAnchor {
							anchor.SectionTitle = section.Title
							break
						}
					}
				}
			}
		}
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		if !validWikiCommentAnchor(anchor) {
			writeEngineeringError(w, baselineError(400, "invalid_request"))
			return
		}
		issue := pgtype.UUID{}
		if input.CarrierIssueID != nil {
			issue, ok = parseUUIDOrBadRequest(w, *input.CarrierIssueID, "carrier_issue_id")
			if !ok {
				return
			}
			if err = s.wikiValidateThreadIssue(r.Context(), issue); err != nil {
				writeEngineeringError(w, err)
				return
			}
		}
		if pureBinding {
			for _, existing := range threads {
				if !existing.ResolvedAt.Valid && existing.IssueID == issue && existing.AnchorKind == anchor.Kind && existing.SectionAnchor == anchor.SectionAnchor && existing.QuoteExact == anchor.Exact {
					thread = existing
					break
				}
			}
		}
		if !thread.ID.Valid {
			if len(threads) >= 500 {
				writeEngineeringError(w, baselineError(422, "baseline_thread_limit"))
				return
			}
			start := pgtype.Int4{}
			if anchor.Start != nil {
				start = pgtype.Int4{Int32: int32(*anchor.Start), Valid: true}
			}
			thread, err = s.q.LabrastroCreateBaselineThread(r.Context(), db.LabrastroCreateBaselineThreadParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, PageID: page.ID, AnchorKind: anchor.Kind, SectionAnchor: anchor.SectionAnchor, SectionTitle: anchor.SectionTitle, QuoteExact: anchor.Exact, QuotePrefix: anchor.Prefix, QuoteSuffix: anchor.Suffix, QuoteStart: start, AnchorRevisionNumber: pgtype.Int4{Int32: anchor.RevisionNumber, Valid: true}, IssueID: issue, CreatedByType: actor.kind, CreatedByID: actor.id})
			if err != nil {
				writeEngineeringError(w, err)
				return
			}
		}
	}
	var comment db.ProjectBaselineComment
	if !pureBinding {
		comments, err := s.q.LabrastroListBaselineComments(r.Context(), db.LabrastroListBaselineCommentsParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ThreadIds: []pgtype.UUID{thread.ID}})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		if len(comments) >= 200 {
			writeEngineeringError(w, baselineError(422, "baseline_comment_limit"))
			return
		}
		comment, err = s.q.LabrastroCreateBaselineComment(r.Context(), db.LabrastroCreateBaselineCommentParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ThreadID: thread.ID, BodyMarkdown: input.Body, AuthorType: actor.kind, AuthorID: actor.id, AuthorTaskID: actor.task})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		if err = s.q.LabrastroTouchBaselineThread(r.Context(), db.LabrastroTouchBaselineThreadParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: thread.ID}); err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	out, err := s.wikiThreadsJSON(r.Context(), []db.ProjectBaselineThread{thread}, rev, false)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err = s.tx.Commit(r.Context()); err != nil {
		writeEngineeringError(w, err)
		return
	}
	h.wikiCommentChanged(thread, actor)
	if pureBinding {
		writeJSON(w, 201, map[string]any{"thread": out[0], "comment": nil, "woke": []CommentTriggerOutcome{}})
		return
	}
	woke := h.wakeWikiComment(r, s, page, &thread, comment, actor)
	out[0].IssueID = uuidToPtr(thread.IssueID)
	if thread.IssueID.Valid {
		if issue, err := h.Queries.GetIssueInWorkspace(r.Context(), db.GetIssueInWorkspaceParams{WorkspaceID: thread.WorkspaceID, ID: thread.IssueID}); err == nil && issue.ProjectID == thread.ProjectID {
			out[0].Identifier = fmt.Sprintf("%s-%d", s.issuePrefix, issue.Number)
		}
		h.wikiCommentChanged(thread, actor)
	}
	writeJSON(w, 201, map[string]any{"thread": out[0], "comment": wikiCommentJSON(comment), "woke": woke})
}

func (h *Handler) LabrastroEditWikiComment(w http.ResponseWriter, r *http.Request) {
	h.mutateWikiComment(w, r, "edit")
}
func (h *Handler) LabrastroDeleteWikiComment(w http.ResponseWriter, r *http.Request) {
	h.mutateWikiComment(w, r, "delete")
}
func (h *Handler) LabrastroResolveWikiThread(w http.ResponseWriter, r *http.Request) {
	h.mutateWikiComment(w, r, "resolve")
}

func (h *Handler) mutateWikiComment(w http.ResponseWriter, r *http.Request, action string) {
	actor, err := engineeringActor(r)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	param := "comment"
	if action == "resolve" {
		param = "thread"
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, param), param)
	if !ok {
		return
	}
	var input struct {
		Body     string `json:"body_markdown"`
		Resolved *bool  `json:"resolved"`
	}
	if action != "delete" && json.NewDecoder(http.MaxBytesReader(w, r.Body, 32768)).Decode(&input) != nil {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	if (action == "edit" && !validWikiCommentBody(input.Body)) || (action == "resolve" && input.Resolved == nil) {
		writeEngineeringError(w, baselineError(400, "invalid_request"))
		return
	}
	s, ok := h.engineeringState(w, r, true)
	if !ok {
		return
	}
	defer s.tx.Rollback(r.Context())
	if err := s.wikiRequireEnabled(); err != nil {
		writeEngineeringError(w, err)
		return
	}
	tid := id
	if action != "resolve" {
		comment, e := s.q.LabrastroGetBaselineComment(r.Context(), db.LabrastroGetBaselineCommentParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: id})
		if e != nil {
			writeEngineeringError(w, e)
			return
		}
		own := comment.AuthorType == actor.kind && comment.AuthorID == actor.id
		admin := actor.kind == "member" && roleAllowed(s.member.Role, "owner", "admin")
		if !own && (action != "delete" || !admin) {
			writeEngineeringError(w, baselineError(403, "baseline_comment_forbidden"))
			return
		}
		tid = comment.ThreadID
	}
	thread, err := s.q.LabrastroGetBaselineThread(r.Context(), db.LabrastroGetBaselineThreadParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: tid})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	var flow issueWorkflowWrite
	var completed db.Issue
	var previous string
	switch action {
	case "edit":
		err = s.q.LabrastroEditBaselineComment(r.Context(), db.LabrastroEditBaselineCommentParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: id, BodyMarkdown: input.Body})
	case "delete":
		err = s.q.LabrastroDeleteBaselineComment(r.Context(), db.LabrastroDeleteBaselineCommentParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: id})
	case "resolve":
		params := db.LabrastroResolveBaselineThreadParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: tid}
		if *input.Resolved {
			params.ResolvedAt = pgtype.Timestamptz{Time: time.Now(), Valid: true}
			params.ResolvedByType = pgtype.Text{String: actor.kind, Valid: true}
			params.ResolvedByID = actor.id
		}
		err = s.q.LabrastroResolveBaselineThread(r.Context(), params)
		if err == nil && *input.Resolved && thread.IssueID.Valid {
			completed, previous, err = s.completeWikiCarrier(r, thread, &flow)
			if err != nil {
				s.tx.Rollback(r.Context())
				if d := h.rejectedRelease(r.Context(), err); d != nil {
					d.respond(w)
					return
				}
			}
		}
	}
	if err == nil {
		err = s.q.LabrastroTouchBaselineThread(r.Context(), db.LabrastroTouchBaselineThreadParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: tid})
	}
	if err == nil && action == "delete" {
		err = s.q.LabrastroDeleteEmptyBaselineThread(r.Context(), db.LabrastroDeleteEmptyBaselineThreadParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: tid})
	}
	if err == nil {
		err = s.tx.Commit(r.Context())
	}
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if completed.ID.Valid {
		resp := issueToResponse(completed, s.issuePrefix)
		h.fillStatusCategory(r.Context(), thread.WorkspaceID, projectaccess.Hidden{}, &resp)
		h.publish(protocol.EventIssueUpdated, uuidToString(thread.WorkspaceID), actor.kind, uuidToString(actor.id), map[string]any{
			"issue":          resp,
			"status_changed": true, "prev_status": previous,
		})
	}
	h.wikiCommentChanged(thread, actor)
	out := map[string]any{"ok": true}
	if flow.warning != nil {
		out["release_check"] = flow.warning
	}
	writeJSON(w, 200, out)
}

const wikiCarrierPrefix = "Wiki 讨论 · "

func isAutoWikiCarrierIssue(issue db.Issue, thread db.ProjectBaselineThread) bool {
	return issue.ProjectID == thread.ProjectID && strings.HasPrefix(issue.Title, wikiCarrierPrefix) &&
		strings.Contains(issue.Description.String, "Thread: "+uuidToString(thread.ID))
}

func (s *engineeringState) completeWikiCarrier(r *http.Request, thread db.ProjectBaselineThread, flow *issueWorkflowWrite) (db.Issue, string, error) {
	ctx := r.Context()
	issue, err := s.q.LockIssueForDescriptionUpdate(ctx, db.LockIssueForDescriptionUpdateParams{ID: thread.IssueID, WorkspaceID: thread.WorkspaceID})
	if errors.Is(err, pgx.ErrNoRows) {
		return db.Issue{}, "", nil
	}
	if err != nil || !isAutoWikiCarrierIssue(issue, thread) {
		return db.Issue{}, "", err
	}
	statuses := issuestatus.NewResolver(thread.WorkspaceID)
	switch statuses.Category(ctx, s.q, issue.Status) {
	case issuestatus.CategoryDone, issuestatus.CategoryClosed:
		return db.Issue{}, "", nil
	}
	def, err := issueworkflow.ForProjectRow(ctx, s.q, s.project)
	if err != nil {
		return db.Issue{}, "", err
	}
	done := issuestatus.Done
	if _, ok := def.Step(done); !ok {
		done = ""
		for _, step := range def.Steps {
			if statuses.WritableCategory(ctx, s.q, step.StatusKey) == issuestatus.CategoryDone {
				done = step.StatusKey
				break
			}
		}
	}
	if done == "" || statuses.Err() != nil {
		return db.Issue{}, "", statuses.Err()
	}
	flow.hidden, err = issueBaselineHiddenProjects(ctx, r, s.q, thread.WorkspaceID)
	if err != nil {
		return db.Issue{}, "", err
	}
	if err := flow.check(ctx, s.q, issue, done); err != nil {
		return db.Issue{}, "", err
	}
	updated, err := s.q.UpdateIssueStatus(ctx, db.UpdateIssueStatusParams{ID: issue.ID, WorkspaceID: issue.WorkspaceID, Status: done})
	return updated, issue.Status, err
}

func (h *Handler) wikiCommentChanged(thread db.ProjectBaselineThread, actor baselineActor) {
	h.publish(protocol.EventProjectBaselineCommentChanged, uuidToString(thread.WorkspaceID), actor.kind, uuidToString(actor.id), map[string]any{"project_id": uuidToString(thread.ProjectID), "page_id": uuidToString(thread.PageID), "thread_id": uuidToString(thread.ID)})
}

func (h *Handler) wakeWikiComment(r *http.Request, s *engineeringState, page db.ProjectBaselinePage, thread *db.ProjectBaselineThread, comment db.ProjectBaselineComment, actor baselineActor) []CommentTriggerOutcome {
	mentions := util.ParseMentions(comment.BodyMarkdown)
	if !hasAgentOrSquadMention(mentions) {
		return []CommentTriggerOutcome{}
	}
	failed := func() []CommentTriggerOutcome {
		out := []CommentTriggerOutcome{}
		for _, m := range mentions {
			if m.Type == "agent" || m.Type == "squad" {
				out = append(out, CommentTriggerOutcome{TargetType: m.Type, TargetID: m.ID, Status: DispatchBlocked, ReasonCode: ReasonInternalError})
			}
		}
		return out
	}
	pid, tid := uuidToString(s.project.ID), uuidToString(thread.ID)
	inert := engineering.AnnotationTicketText
	excerpt := []rune(thread.QuoteExact)
	if len(excerpt) > 24 {
		excerpt = excerpt[:24]
	}
	deep := url.Values{"tab": {"wiki"}, "page": {page.Slug}, "section": {thread.SectionAnchor}, "thread": {tid}}
	workspace, workspaceErr := h.Queries.GetWorkspace(r.Context(), thread.WorkspaceID)
	if workspaceErr != nil {
		return failed()
	}
	linkLabel := inert(page.Title)
	if linkLabel == "" {
		linkLabel = page.Slug
	}
	description := fmt.Sprintf("Wiki: [%s](/%s/projects/%s?%s)\n\nThread: %s\n\n`multica project baseline comment show %s --thread %s --with-section`\n\n`multica project baseline comment reply %s --thread %s --content-file reply.md`", linkLabel, url.PathEscape(workspace.Slug), pid, deep.Encode(), tid, pid, tid, pid, tid)
	var issue db.Issue
	var err error
	if thread.IssueID.Valid {
		issue, err = h.Queries.GetIssueInWorkspace(r.Context(), db.GetIssueInWorkspaceParams{WorkspaceID: thread.WorkspaceID, ID: thread.IssueID})
		if err == nil && issue.ProjectID != thread.ProjectID {
			return failed()
		}
	} else {
		title := wikiCarrierPrefix + engineering.NormalizeCommentText(page.Title) + " · " + engineering.NormalizeCommentText(string(excerpt))
		result, e := h.IssueService.Create(r.Context(), service.IssueCreateParams{WorkspaceID: thread.WorkspaceID, ProjectID: thread.ProjectID, Title: title, Description: pgtype.Text{String: description, Valid: true}, Priority: "medium", CreatorType: actor.kind, CreatorID: actor.id}, service.IssueCreateOpts{BaselineThreadID: thread.ID, ActorID: uuidToString(actor.id)})
		issue, err = result.Issue, e
	}
	if err != nil {
		return failed()
	}
	thread.IssueID = issue.ID
	quote := []rune(thread.QuoteExact)
	if len(quote) > 120 {
		quote = quote[:120]
	}
	header := fmt.Sprintf("Wiki: %s · %s\n\n> %s\n\n%s\n\n`multica project baseline write %s --page %s --base %d --source-issue %s --content-file page.md`\n\n---\n\n", inert(page.Title), inert(thread.SectionTitle), inert(string(quote)), description, pid, page.Slug, page.LastRevisionNumber, uuidToString(issue.ID))
	row, err := h.Queries.CreateComment(r.Context(), db.CreateCommentParams{WorkspaceID: thread.WorkspaceID, IssueID: issue.ID, AuthorType: actor.kind, AuthorID: actor.id, SourceTaskID: actor.task, Type: "comment", Content: header + comment.BodyMarkdown})
	if err != nil {
		return failed()
	}
	carrier := row.Comment()
	h.publish(protocol.EventCommentCreated, uuidToString(thread.WorkspaceID), actor.kind, uuidToString(actor.id), map[string]any{"comment": commentToResponse(carrier, nil, nil), "issue_title": issue.Title, "issue_assignee_type": textToPtr(issue.AssigneeType), "issue_assignee_id": uuidToPtr(issue.AssigneeID), "issue_status": issue.Status})
	outcomes, _ := h.triggerTasksForComment(r.Context(), issue, carrier, nil, actor.kind, uuidToString(actor.id), h.invokeOriginatorFromRequest(r, actor.kind, uuidToString(actor.id)), nil, commentSteerRequest{})
	if outcomes == nil {
		outcomes = []CommentTriggerOutcome{}
	}
	return outcomes
}
