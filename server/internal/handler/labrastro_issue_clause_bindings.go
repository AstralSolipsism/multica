package handler

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type issueBaselineBindingVersion struct {
	ID             string `json:"id"`
	RevisionNumber int32  `json:"revision_number"`
	VersionState   string `json:"version_state"`
}

type issueBaselineBindingItem struct {
	Origin                string                       `json:"origin"`
	ID                    string                       `json:"id"`
	IssueID               string                       `json:"issue_id"`
	IssueProjectID        string                       `json:"issue_project_id"`
	TargetProjectID       string                       `json:"target_project_id"`
	ClauseID              string                       `json:"clause_id"`
	ClauseKey             string                       `json:"clause_key"`
	Title                 string                       `json:"title"`
	PageSlug              string                       `json:"page_slug"`
	PageTitle             string                       `json:"page_title"`
	SectionAnchor         string                       `json:"section_anchor"`
	RelationKind          string                       `json:"relation_kind"`
	BasisClauseVersionID  *string                      `json:"basis_clause_version_id,omitempty"`
	TargetClauseVersionID *string                      `json:"target_clause_version_id,omitempty"`
	Basis                 *issueBaselineBindingVersion `json:"basis,omitempty"`
	Target                *issueBaselineBindingVersion `json:"target,omitempty"`
	LatestEffective       *issueBaselineBindingVersion `json:"latest_effective,omitempty"`
	IssueIdentifier       string                       `json:"issue_identifier,omitempty"`
	IssueTitle            string                       `json:"issue_title,omitempty"`
	IssueStatus           string                       `json:"issue_status,omitempty"`
	IssueStatusCategory   string                       `json:"issue_status_category,omitempty"`
	Historical            bool                         `json:"historical"`

	// Compare contract semantics, including across editorial revisions.
	BasisSuperseded        *bool `json:"basis_superseded,omitempty"`
	TargetMatchesEffective bool  `json:"target_matches_effective,omitempty"`
}

type issueBaselineRevisionSourceItem struct {
	wikiIssueThreadRef
	Origin          string `json:"origin"`
	SourceIssueID   string `json:"source_issue_id"`
	RevisionNumber  int32  `json:"revision_number"`
	IssueProjectID  string `json:"issue_project_id"`
	TargetProjectID string `json:"target_project_id"`
	IssueIdentifier string `json:"issue_identifier,omitempty"`
	IssueTitle      string `json:"issue_title,omitempty"`
	IssueStatus     string `json:"issue_status,omitempty"`
}

type issueBaselineBindingRequest struct {
	ID                    string  `json:"id"`
	ProjectID             string  `json:"project_id"`
	ClauseID              string  `json:"clause_id"`
	RelationKind          string  `json:"relation_kind"`
	BasisClauseVersionID  *string `json:"basis_clause_version_id"`
	TargetClauseVersionID *string `json:"target_clause_version_id"`
}

// issueBaselineHiddenProjects resolves every current run principal even when
// the workspace has no private projects: guest principals also restrict
// workspace-visible projects.
func issueBaselineHiddenProjects(ctx context.Context, r *http.Request, q *db.Queries, workspaceID pgtype.UUID) (projectaccess.Hidden, error) {
	if r.Header.Get("X-Actor-Source") == "task_token" {
		identity, ok := auth.IdentityFromContext(r.Context())
		if !ok || identity.CredentialKind != "task" || identity.WorkspaceID != uuidToString(workspaceID) {
			return projectaccess.Hidden{}, pgx.ErrNoRows
		}
		agentID, err := util.ParseUUID(identity.AgentID)
		if err != nil {
			return projectaccess.Hidden{}, pgx.ErrNoRows
		}
		taskID, err := util.ParseUUID(identity.TaskID)
		if err != nil {
			return projectaccess.Hidden{}, pgx.ErrNoRows
		}
		task, err := q.GetAgentTask(ctx, taskID)
		if err != nil {
			return projectaccess.Hidden{}, err
		}
		agent, err := q.GetAgent(ctx, agentID)
		if err != nil {
			return projectaccess.Hidden{}, err
		}
		if task.AgentID != agentID || task.Status == "cancelled" || agent.WorkspaceID != workspaceID || agent.ArchivedAt.Valid {
			return projectaccess.Hidden{}, pgx.ErrNoRows
		}
		principals := projectaccess.RunPrincipals(task, agent.OwnerID)
		if len(principals) == 0 || !principals[0].Valid {
			return projectaccess.Hidden{}, pgx.ErrNoRows
		}
		return projectaccess.ForPrincipals(ctx, q, workspaceID, principals...)
	}
	userID, err := util.ParseUUID(requestUserID(r))
	if err != nil {
		return projectaccess.ForPrincipals(ctx, q, workspaceID)
	}
	if member, ok := ctxMember(ctx); ok && member.WorkspaceID == workspaceID && member.UserID == userID {
		return projectaccess.ForMember(ctx, q, member)
	}
	return projectaccess.ForPrincipals(ctx, q, workspaceID, userID)
}

func issueBaselineBindingSnapshot(id pgtype.UUID, revision pgtype.Int4, state pgtype.Text) *issueBaselineBindingVersion {
	if !id.Valid || !revision.Valid || !state.Valid {
		return nil
	}
	return &issueBaselineBindingVersion{ID: uuidToString(id), RevisionNumber: revision.Int32, VersionState: state.String}
}

func issueBaselineBindingSectionAnchor(row db.ListIssueBaselineClauseBindingsRow) string {
	var clauseSection clauses.Section
	found := false
	for _, section := range clauses.Sections(uuidToString(row.PageID), row.ContentMarkdown) {
		if section.Key == row.ClauseKey {
			clauseSection, found = section, true
			break
		}
	}
	if !found {
		return row.ClauseKey
	}
	idx := engineering.NewWikiIndex([]engineering.WikiPageContent{{Slug: row.PageSlug, Content: row.ContentMarkdown}})
	positions := [4]int{}
	for _, heading := range idx.SectionsForSlug(row.PageSlug) {
		positions[heading.Level]++
		if heading.Level == clauseSection.Level && positions[heading.Level] == clauseSection.Position {
			return heading.Anchor
		}
	}
	return row.ClauseKey
}

func issueBaselineBindingResponse(row db.ListIssueBaselineClauseBindingsRow, prefix, category string) issueBaselineBindingItem {
	item := issueBaselineBindingItem{
		Origin: "clause_binding", ID: uuidToString(row.ID), IssueID: uuidToString(row.IssueID),
		IssueProjectID: uuidToString(row.IssueProjectID), TargetProjectID: uuidToString(row.TargetProjectID),
		ClauseID: uuidToString(row.ClauseID), ClauseKey: row.ClauseKey,
		PageSlug: row.PageSlug, PageTitle: row.PageTitle, RelationKind: row.RelationKind,
		BasisClauseVersionID: uuidToPtr(row.BasisClauseVersionID), TargetClauseVersionID: uuidToPtr(row.TargetClauseVersionID),
		Basis:           issueBaselineBindingSnapshot(row.BasisID, row.BasisRevisionNumber, row.BasisVersionState),
		Target:          issueBaselineBindingSnapshot(row.TargetID, row.TargetRevisionNumber, row.TargetVersionState),
		LatestEffective: issueBaselineBindingSnapshot(row.LatestEffectiveID, row.LatestEffectiveRevisionNumber, row.LatestEffectiveVersionState),
		IssueIdentifier: prefix + "-" + strconv.FormatInt(int64(row.IssueNumber), 10),
		IssueTitle:      row.IssueTitle, IssueStatus: row.IssueStatus, IssueStatusCategory: category,
		Historical:             row.Historical,
		TargetMatchesEffective: row.TargetMatchesEffective,
	}
	if row.Historical {
		// Use the same pinned heading as the receipt, even after a move or rename.
		revision := contractRevision{sections: clauses.Sections(uuidToString(row.PageID), row.ContentMarkdown)}
		section, err := revision.section(row.ClauseKey, row.TargetHash.String)
		if err == nil {
			item.ClauseKey, item.Title, item.SectionAnchor = section.Key, section.Title, section.Anchor
		}
	} else {
		item.Title, item.SectionAnchor = row.ClauseTitle, issueBaselineBindingSectionAnchor(row)
	}
	if row.BasisClauseVersionID.Valid && row.BasisSuperseded.Valid {
		item.BasisSuperseded = &row.BasisSuperseded.Bool
	}
	return item
}

func issueBaselineRevisionSourceResponse(row db.ListIssueBaselineRevisionSourcesRow, prefix string) issueBaselineRevisionSourceItem {
	return issueBaselineRevisionSourceItem{
		wikiIssueThreadRef: wikiIssueThreadRef{
			IssueID: uuidToString(row.IssueID), PageID: uuidToString(row.PageID), PageSlug: row.PageSlug,
			PageTitle: row.PageTitle, AnchorKind: "section", QuoteExact: row.ChangeSummary,
			AnchorState: "anchored", UpdatedAt: row.UpdatedAt.Time.UTC().Format(time.RFC3339Nano),
			ThreadID: "", SectionAnchor: "", SectionTitle: "",
		},
		Origin: "revision_source", SourceIssueID: uuidToString(row.IssueID), RevisionNumber: row.RevisionNumber,
		IssueProjectID: uuidToString(row.IssueProjectID), TargetProjectID: uuidToString(row.TargetProjectID),
		IssueIdentifier: prefix + "-" + strconv.FormatInt(int64(row.IssueNumber), 10),
		IssueTitle:      row.IssueTitle, IssueStatus: row.IssueStatus,
	}
}

func issueBaselineIncludeCompleted(w http.ResponseWriter, r *http.Request) (bool, bool) {
	value := r.URL.Query().Get("include_completed")
	if value == "" {
		return true, true
	}
	include, err := strconv.ParseBool(value)
	if err != nil {
		writeErrorCode(w, http.StatusBadRequest, "invalid_request", "include_completed must be a boolean")
		return false, false
	}
	return include, true
}

func (h *Handler) listIssueBaselineBindingItems(w http.ResponseWriter, r *http.Request, params db.ListIssueBaselineClauseBindingsParams, hidden projectaccess.Hidden) {
	workspaceID := params.WorkspaceID
	completed, err := issuestatus.ExpandCategories(r.Context(), h.Queries, workspaceID, []string{issuestatus.CategoryDone, issuestatus.CategoryClosed})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	params.CompletedStatusKeys = completed
	rows, err := h.Queries.ListIssueBaselineClauseBindings(r.Context(), params)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	sources, err := h.Queries.ListIssueBaselineRevisionSources(r.Context(), db.ListIssueBaselineRevisionSourcesParams{
		WorkspaceID: workspaceID, IssueID: params.IssueID, TargetProjectID: params.TargetProjectID,
		ClauseID: params.ClauseID, IncludeCompleted: params.IncludeCompleted, CompletedStatusKeys: completed,
	})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	items := make([]any, 0, len(rows)+len(sources))
	restricted := 0
	prefix := h.getIssuePrefix(r.Context(), workspaceID)
	statuses := issuestatus.NewResolver(workspaceID)
	for _, row := range rows {
		if !hidden.CanSeeProject(row.IssueProjectID) || !hidden.CanSeeProject(row.CurrentProjectID) || !hidden.CanSeeProject(row.TargetProjectID) {
			restricted++
			continue
		}
		items = append(items, issueBaselineBindingResponse(row, prefix, statuses.Category(r.Context(), h.issueStatusCatalog(), row.IssueStatus)))
	}
	for _, row := range sources {
		if !hidden.CanSeeProject(row.IssueProjectID) || !hidden.CanSeeProject(row.TargetProjectID) {
			restricted++
			continue
		}
		items = append(items, issueBaselineRevisionSourceResponse(row, prefix))
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "restricted_count": restricted})
}

func (h *Handler) getIssueBaselineBindings(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUserWithDescription(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	hidden, err := issueBaselineHiddenProjects(r.Context(), r, h.Queries, issue.WorkspaceID)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if !hidden.CanSeeProject(issue.ProjectID) {
		writeError(w, http.StatusNotFound, "issue not found")
		return
	}
	params := db.ListIssueBaselineClauseBindingsParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, IncludeCompleted: true}
	h.listIssueBaselineBindingItems(w, r, params, hidden)
}

func (h *Handler) getClauseBaselineIssues(w http.ResponseWriter, r *http.Request) {
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	clauseID, err := util.ParseUUID(chi.URLParam(r, "clauseId"))
	if err != nil {
		writeEngineeringError(w, baselineError(http.StatusNotFound, "clause_not_found"))
		return
	}
	if _, err = h.Queries.GetIssueBaselineBindingClauseIncludingRetired(r.Context(), db.GetIssueBaselineBindingClauseIncludingRetiredParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: clauseID}); err != nil {
		writeEngineeringError(w, err)
		return
	}
	include, ok := issueBaselineIncludeCompleted(w, r)
	if !ok {
		return
	}
	hidden, err := issueBaselineHiddenProjects(r.Context(), r, h.Queries, s.project.WorkspaceID)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if !hidden.CanSeeProject(s.project.ID) {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}
	params := db.ListIssueBaselineClauseBindingsParams{WorkspaceID: s.project.WorkspaceID, TargetProjectID: s.project.ID, ClauseID: clauseID, IncludeCompleted: include}
	h.listIssueBaselineBindingItems(w, r, params, hidden)
}

func issueBaselineOptionalVersion(value *string) (pgtype.UUID, error) {
	if value == nil || *value == "" {
		return pgtype.UUID{}, nil
	}
	return util.ParseUUID(*value)
}

var errIssueBaselineBindingWriteChanged = errors.New("issue baseline binding write scope changed")

// Binding writes and delivery receipts share the same teardown fences.
func lockIssueBaselineScope(ctx context.Context, q *db.Queries, issue db.Issue, projectIDs []pgtype.UUID) (db.LockIssueBaselineBindingIssueRow, error) {
	if _, err := q.LockIssueBaselineBindingWorkspace(ctx, issue.WorkspaceID); err != nil {
		return db.LockIssueBaselineBindingIssueRow{}, err
	}
	ids := make([]pgtype.UUID, 0, len(projectIDs)+1)
	if issue.ProjectID.Valid {
		ids = append(ids, issue.ProjectID)
	}
	for _, id := range projectIDs {
		if id.Valid {
			ids = append(ids, id)
		}
	}
	slices.SortFunc(ids, func(a, b pgtype.UUID) int { return bytes.Compare(a.Bytes[:], b.Bytes[:]) })
	ids = slices.Compact(ids)
	lockedProjects, err := q.LockIssueBaselineBindingProjects(ctx, db.LockIssueBaselineBindingProjectsParams{WorkspaceID: issue.WorkspaceID, ProjectIds: ids})
	if err != nil {
		return db.LockIssueBaselineBindingIssueRow{}, err
	}
	if len(lockedProjects) != len(ids) {
		return db.LockIssueBaselineBindingIssueRow{}, pgx.ErrNoRows
	}
	locked, err := q.LockIssueBaselineBindingIssue(ctx, db.LockIssueBaselineBindingIssueParams{WorkspaceID: issue.WorkspaceID, ID: issue.ID})
	if err != nil {
		return db.LockIssueBaselineBindingIssueRow{}, err
	}
	// The lock set was derived from the pre-transaction issue. A concurrent
	// transfer needs a new attempt so its new source project is locked too.
	if locked.ProjectID != issue.ProjectID {
		return db.LockIssueBaselineBindingIssueRow{}, errIssueBaselineBindingWriteChanged
	}
	return locked, nil
}

func (h *Handler) lockIssueBaselineBindingWrite(ctx context.Context, r *http.Request, q *db.Queries, issue db.Issue, projectIDs ...pgtype.UUID) (db.LockIssueBaselineBindingIssueRow, projectaccess.Hidden, error) {
	locked, err := lockIssueBaselineScope(ctx, q, issue, projectIDs)
	if err != nil {
		return db.LockIssueBaselineBindingIssueRow{}, projectaccess.Hidden{}, err
	}
	hidden, err := issueBaselineHiddenProjects(ctx, r, q, issue.WorkspaceID)
	if err != nil {
		return db.LockIssueBaselineBindingIssueRow{}, projectaccess.Hidden{}, err
	}
	return locked, hidden, nil
}

func issueBaselineBindingTerminal(ctx context.Context, q *db.Queries, workspaceID pgtype.UUID, statuses ...string) (bool, error) {
	for _, status := range statuses {
		category, err := issuestatus.CategoryWithError(ctx, q, workspaceID, status)
		if err != nil {
			return false, err
		}
		if category == issuestatus.CategoryDone || category == issuestatus.CategoryClosed {
			return true, nil
		}
	}
	return false, nil
}

// The delivery project remains an access boundary, even when one update
// changes both the issue's project and its terminal status.
func moveIssueBaselineBindings(ctx context.Context, q *db.Queries, previous, issue db.Issue) error {
	terminal, err := issueBaselineBindingTerminal(ctx, q, issue.WorkspaceID, previous.Status, issue.Status)
	if err != nil || terminal {
		return err
	}
	if !issue.ProjectID.Valid {
		return q.DeleteIssueBaselineClauseBindingsForIssueProject(ctx, db.DeleteIssueBaselineClauseBindingsForIssueProjectParams{
			WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, IssueProjectID: previous.ProjectID,
		})
	}
	return q.UpdateIssueBaselineClauseBindingIssueProject(ctx, db.UpdateIssueBaselineClauseBindingIssueProjectParams{
		WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, IssueProjectID: issue.ProjectID, PreviousProjectID: previous.ProjectID,
	})
}

func writeIssueBaselineBindingLockError(w http.ResponseWriter, err error) {
	if errors.Is(err, errIssueBaselineBindingWriteChanged) {
		writeEngineeringError(w, baselineError(http.StatusConflict, "baseline_binding_write_conflict"))
		return
	}
	writeEngineeringError(w, err)
}

func (h *Handler) writeIssueBaselineBinding(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUserWithDescription(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	var input issueBaselineBindingRequest
	if !decodeEngineering(w, r, &input) {
		return
	}
	targetProjectID, err := util.ParseUUID(input.ProjectID)
	if err != nil {
		writeEngineeringError(w, baselineError(http.StatusBadRequest, "invalid_target_project"))
		return
	}
	clauseID, err := util.ParseUUID(input.ClauseID)
	if err != nil {
		writeEngineeringError(w, baselineError(http.StatusBadRequest, "invalid_clause"))
		return
	}
	switch input.RelationKind {
	case "follows", "changes", "verifies":
	default:
		writeEngineeringError(w, baselineError(http.StatusUnprocessableEntity, "invalid_relation_kind"))
		return
	}
	var bindingID, oldTarget pgtype.UUID
	lookup := db.GetIssueBaselineClauseBindingTargetParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, IssueProjectID: issue.ProjectID}
	if r.Method == http.MethodPut && input.ID != "" {
		bindingID, err = util.ParseUUID(input.ID)
		if err != nil {
			writeEngineeringError(w, baselineError(http.StatusBadRequest, "invalid_binding"))
			return
		}
		lookup.ID = bindingID
		oldTarget, err = h.Queries.GetIssueBaselineClauseBindingTarget(r.Context(), lookup)
		if errors.Is(err, pgx.ErrNoRows) {
			writeEngineeringError(w, baselineError(http.StatusNotFound, "baseline_binding_not_found"))
			return
		}
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	locked, hidden, err := h.lockIssueBaselineBindingWrite(r.Context(), r, q, issue, targetProjectID, oldTarget)
	if err != nil {
		writeIssueBaselineBindingLockError(w, err)
		return
	}
	if !locked.ProjectID.Valid {
		writeEngineeringError(w, baselineError(http.StatusUnprocessableEntity, "issue_project_required"))
		return
	}
	if !hidden.CanSeeProject(locked.ProjectID) {
		writeError(w, http.StatusNotFound, "issue not found")
		return
	}
	if !hidden.CanSeeProject(targetProjectID) {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}
	if bindingID.Valid {
		currentTarget, lookupErr := q.GetIssueBaselineClauseBindingTarget(r.Context(), lookup)
		if errors.Is(lookupErr, pgx.ErrNoRows) {
			writeEngineeringError(w, baselineError(http.StatusNotFound, "baseline_binding_not_found"))
			return
		}
		if lookupErr != nil {
			writeEngineeringError(w, lookupErr)
			return
		}
		if currentTarget != oldTarget {
			writeIssueBaselineBindingLockError(w, errIssueBaselineBindingWriteChanged)
			return
		}
		if !hidden.CanSeeProject(currentTarget) {
			writeError(w, http.StatusNotFound, "baseline binding not found")
			return
		}
	}
	terminal, err := issueBaselineBindingTerminal(r.Context(), q, issue.WorkspaceID, locked.Status)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if terminal {
		if r.Method != http.MethodPost {
			writeEngineeringError(w, baselineError(http.StatusConflict, "issue_terminal"))
			return
		}
		_, err = q.GetIssueBaselineClauseBindingID(r.Context(), db.GetIssueBaselineClauseBindingIDParams{
			WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, ClauseID: clauseID, RelationKind: input.RelationKind,
		})
		if err == nil {
			writeEngineeringError(w, baselineError(http.StatusConflict, "issue_terminal"))
			return
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			writeEngineeringError(w, err)
			return
		}
	}
	clause, err := q.GetIssueBaselineBindingClause(r.Context(), db.GetIssueBaselineBindingClauseParams{
		WorkspaceID: issue.WorkspaceID, IssueProjectID: locked.ProjectID, ProjectID: targetProjectID, ID: clauseID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		writeEngineeringError(w, baselineError(http.StatusNotFound, "clause_not_found"))
		return
	}
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if !clause.EngineeringEnabled {
		writeErrorCode(w, http.StatusConflict, "engineering_disabled", "Enable Engineering in both the issue project and the clause project before binding.")
		return
	}
	basisID, err := issueBaselineOptionalVersion(input.BasisClauseVersionID)
	if err != nil {
		writeEngineeringError(w, baselineError(http.StatusBadRequest, "invalid_basis_clause_version"))
		return
	}
	targetID, err := issueBaselineOptionalVersion(input.TargetClauseVersionID)
	if err != nil {
		writeEngineeringError(w, baselineError(http.StatusBadRequest, "invalid_target_clause_version"))
		return
	}
	if !targetID.Valid && input.RelationKind != "changes" {
		targetID = clause.EffectiveVersionID
	}
	if input.RelationKind == "changes" && (!basisID.Valid || !targetID.Valid) {
		writeEngineeringError(w, baselineError(http.StatusUnprocessableEntity, "changes_versions_required"))
		return
	}
	if !targetID.Valid {
		writeEngineeringError(w, baselineError(http.StatusUnprocessableEntity, "target_clause_version_required"))
		return
	}
	params := db.GetIssueBaselineBindingClauseVersionParams{WorkspaceID: issue.WorkspaceID, ProjectID: targetProjectID, ClauseID: clauseID, ID: targetID}
	target, err := q.GetIssueBaselineBindingClauseVersion(r.Context(), params)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			err = baselineError(http.StatusUnprocessableEntity, "target_clause_version_mismatch")
		}
		writeEngineeringError(w, err)
		return
	}
	var basis db.GetIssueBaselineBindingClauseVersionRow
	if basisID.Valid {
		params.ID = basisID
		basis, err = q.GetIssueBaselineBindingClauseVersion(r.Context(), params)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				err = baselineError(http.StatusUnprocessableEntity, "basis_clause_version_mismatch")
			}
			writeEngineeringError(w, err)
			return
		}
	}
	if input.RelationKind == "changes" && basis.SemanticVersionID == target.SemanticVersionID {
		writeEngineeringError(w, baselineError(http.StatusUnprocessableEntity, "changes_versions_not_semantically_distinct"))
		return
	}
	upsert := db.UpsertIssueBaselineClauseBindingParams{
		WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, IssueProjectID: locked.ProjectID,
		TargetProjectID: targetProjectID, ClauseID: clauseID, RelationKind: input.RelationKind,
		BasisClauseVersionID: basisID, TargetClauseVersionID: targetID, AllowUpdate: !terminal,
	}
	if bindingID.Valid {
		_, err = q.UpdateIssueBaselineClauseBinding(r.Context(), db.UpdateIssueBaselineClauseBindingParams{
			WorkspaceID: upsert.WorkspaceID, IssueID: upsert.IssueID, ID: bindingID,
			IssueProjectID: upsert.IssueProjectID, TargetProjectID: upsert.TargetProjectID,
			ClauseID: upsert.ClauseID, RelationKind: upsert.RelationKind,
			BasisClauseVersionID: upsert.BasisClauseVersionID, TargetClauseVersionID: upsert.TargetClauseVersionID,
		})
	} else {
		bindingID, err = q.UpsertIssueBaselineClauseBinding(r.Context(), upsert)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		if terminal {
			writeEngineeringError(w, baselineError(http.StatusConflict, "issue_terminal"))
		} else {
			writeIssueBaselineBindingLockError(w, errIssueBaselineBindingWriteChanged)
		}
		return
	}
	if isUniqueViolation(err) {
		writeEngineeringError(w, baselineError(http.StatusConflict, "baseline_binding_exists"))
		return
	}
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		writeEngineeringError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": uuidToString(bindingID)})
}

func (h *Handler) deleteIssueBaselineBinding(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUserWithDescription(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	bindingID, err := util.ParseUUID(chi.URLParam(r, "bindingId"))
	if err != nil {
		writeEngineeringError(w, baselineError(http.StatusNotFound, "baseline_binding_not_found"))
		return
	}
	lookup := db.GetIssueBaselineClauseBindingTargetParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, IssueProjectID: issue.ProjectID, ID: bindingID}
	target, err := h.Queries.GetIssueBaselineClauseBindingTarget(r.Context(), lookup)
	if errors.Is(err, pgx.ErrNoRows) {
		writeEngineeringError(w, baselineError(http.StatusNotFound, "baseline_binding_not_found"))
		return
	}
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	locked, hidden, err := h.lockIssueBaselineBindingWrite(r.Context(), r, q, issue, target)
	if err != nil {
		writeIssueBaselineBindingLockError(w, err)
		return
	}
	currentTarget, err := q.GetIssueBaselineClauseBindingTarget(r.Context(), lookup)
	if errors.Is(err, pgx.ErrNoRows) {
		writeEngineeringError(w, baselineError(http.StatusNotFound, "baseline_binding_not_found"))
		return
	}
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if currentTarget != target {
		writeIssueBaselineBindingLockError(w, errIssueBaselineBindingWriteChanged)
		return
	}
	if !hidden.CanSeeProject(locked.ProjectID) || !hidden.CanSeeProject(currentTarget) {
		writeError(w, http.StatusNotFound, "baseline binding not found")
		return
	}
	terminal, err := issueBaselineBindingTerminal(r.Context(), q, issue.WorkspaceID, locked.Status)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if terminal {
		writeEngineeringError(w, baselineError(http.StatusConflict, "issue_terminal"))
		return
	}
	_, err = q.DeleteIssueBaselineClauseBinding(r.Context(), db.DeleteIssueBaselineClauseBindingParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, ID: bindingID})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		writeEngineeringError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) RegisterLabrastroIssueClauseBindingRoutes(r chi.Router) {
	r.Get("/baseline-bindings", h.LabrastroIssueBaselineBindings)
	r.Post("/baseline-bindings", h.LabrastroIssueBaselineBindings)
	r.Put("/baseline-bindings", h.LabrastroIssueBaselineBindings)
	r.Delete("/baseline-bindings/{bindingId}", h.LabrastroIssueBaselineBindings)
}

func (h *Handler) LabrastroIssueBaselineBindings(w http.ResponseWriter, r *http.Request) {
	if chi.URLParam(r, "clauseId") != "" {
		h.getClauseBaselineIssues(w, r)
		return
	}
	switch r.Method {
	case http.MethodGet:
		h.getIssueBaselineBindings(w, r)
	case http.MethodPost, http.MethodPut:
		h.writeIssueBaselineBinding(w, r)
	case http.MethodDelete:
		h.deleteIssueBaselineBinding(w, r)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}
