package handler

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) resolveBaselineAttachment(w http.ResponseWriter, r *http.Request, workspaceID string, params *db.CreateAttachmentParams) (*db.ProjectBaselinePage, bool) {
	// Baseline-wiki artifacts (the compiled LikeC4 canvas) bind to the page
	// that references them, so the page read can resolve `src="name.html"`
	// against its own attachment list exactly like Issue and Chat do.
	var baselinePage *db.ProjectBaselinePage
	if pageID := r.FormValue("baseline_page_id"); pageID != "" {
		pageUUID, ok := parseUUIDOrBadRequest(w, pageID, "baseline_page_id")
		if !ok {
			return nil, false
		}
		page, err := h.Queries.LabrastroGetBaselinePage(r.Context(), db.LabrastroGetBaselinePageParams{
			WorkspaceID: parseUUID(workspaceID),
			ID:          pageUUID,
		})
		if err != nil || page.ArchivedAt.Valid {
			writeError(w, http.StatusForbidden, "invalid baseline_page_id")
			return nil, false
		}
		if !h.requireProjectVisible(w, r, workspaceID, page.ProjectID, http.StatusForbidden, "invalid baseline_page_id") {
			return nil, false
		}
		params.BaselinePageID = page.ID
		baselinePage = &page
		if revisionID := r.FormValue("baseline_revision_id"); revisionID != "" {
			revisionUUID, ok := parseUUIDOrBadRequest(w, revisionID, "baseline_revision_id")
			if !ok {
				return nil, false
			}
			revision, err := h.Queries.LabrastroGetBaselineRevision(r.Context(), db.LabrastroGetBaselineRevisionParams{
				WorkspaceID: page.WorkspaceID,
				ProjectID:   page.ProjectID,
				ID:          revisionUUID,
			})
			if err != nil || revision.PageID != page.ID {
				writeError(w, http.StatusForbidden, "invalid baseline_revision_id")
				return nil, false
			}
			params.BaselineRevisionID = revision.ID
		}
	} else if r.FormValue("baseline_revision_id") != "" {
		writeError(w, http.StatusBadRequest, "baseline_revision_id requires baseline_page_id")
		return nil, false
	}
	return baselinePage, true
}

func validateBaselineAttachmentOwner(w http.ResponseWriter, params db.CreateAttachmentParams) bool {
	// One upload has exactly one owner. A mixed row would let an Issue or
	// Chat claim a private wiki artifact (or the reverse), so refuse it
	// before anything is stored.
	if params.BaselinePageID.Valid && (params.IssueID.Valid || params.CommentID.Valid || params.ChatSessionID.Valid || params.TaskID.Valid) {
		writeError(w, http.StatusBadRequest, "baseline_page_id cannot be combined with issue_id, comment_id, chat_session_id or task_id")
		return false
	}
	return true
}

func (h *Handler) persistBaselineAttachment(w http.ResponseWriter, r *http.Request, params db.CreateAttachmentParams, projectID pgtype.UUID) (db.CreateAttachmentRow, bool) {
	att, err := h.createBaselinePageAttachment(r.Context(), r, params, projectID)
	if err != nil {
		// The page (or its project/revision) disappeared or was archived
		// while the bytes uploaded; never leave an unreachable object.
		h.deleteS3Objects(r.Context(), []string{params.Url})
		if writeRequestCancellation(w, r, err) {
			return att, false
		}
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusForbidden, "invalid baseline_page_id")
			return att, false
		}
		slog.Error("failed to create baseline attachment record", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to create attachment record")
		return att, false
	}
	return att, true
}

func (h *Handler) publishBaselineAttachment(baselinePage *db.ProjectBaselinePage, workspaceID, uploaderType, uploaderID string) {
	if baselinePage != nil {
		// The page revision was written before its artifact uploaded;
		// this event lets open readers pick the canvas up without a
		// manual refresh.
		h.publish(protocol.EventProjectBaselineChanged, workspaceID, uploaderType, uploaderID, map[string]any{
			"project_id": uuidToString(baselinePage.ProjectID), "page_id": uuidToString(baselinePage.ID),
			"slug": baselinePage.Slug, "change": "attachments", "revision_number": baselinePage.LastRevisionNumber,
		})
	}
}

// createBaselinePageAttachment writes a page-owned attachment under a fixed
// lock order: workspace share lock, the permission-bearing member rows (sorted),
// the project row, project-member rows, then a fresh page/revision
// revalidation. Member removal and project deletion either land before these
// locks (and the revalidation refuses) or wait until the attachment commits;
// an upload that races a deletion therefore cannot leave an orphan row.
func (h *Handler) createBaselinePageAttachment(ctx context.Context, r *http.Request, params db.CreateAttachmentParams, projectID pgtype.UUID) (db.CreateAttachmentRow, error) {
	return wakeupWrite(h, r, func(q *db.Queries) (db.CreateAttachmentRow, error) {
		if _, err := q.LockWorkspaceForAttachmentUpload(ctx, params.WorkspaceID); err != nil {
			return db.CreateAttachmentRow{}, err
		}
		if _, err := q.LabrastroLockEngineeringProject(ctx, db.LabrastroLockEngineeringProjectParams{
			WorkspaceID: params.WorkspaceID,
			ID:          projectID,
		}); err != nil {
			return db.CreateAttachmentRow{}, err
		}
		// Re-check the CURRENT principals, not the snapshot from before the
		// bytes uploaded: membership and private-project access may have been
		// revoked in the meantime. An agent run is bounded by the same two
		// humans as hiddenProjectsForAgentRun (task originator/accountable user
		// and the agent owner); a human upload by that user alone.
		principals := make([]pgtype.UUID, 0, 2)
		if params.UploaderType == "agent" {
			if r.Header.Get("X-Actor-Source") != "task_token" {
				return db.CreateAttachmentRow{}, pgx.ErrNoRows
			}
			taskUUID, err := util.ParseUUID(r.Header.Get("X-Task-ID"))
			if err != nil {
				return db.CreateAttachmentRow{}, pgx.ErrNoRows
			}
			task, err := q.GetAgentTask(ctx, taskUUID)
			if err != nil {
				return db.CreateAttachmentRow{}, err
			}
			agent, err := q.GetAgent(ctx, params.UploaderID)
			if err != nil {
				return db.CreateAttachmentRow{}, err
			}
			// Liveness gate: a cancelled task or an archived agent must not
			// keep writing through a stale capability. Both rows are read in
			// this transaction after the project lock.
			if task.AgentID != params.UploaderID || task.Status == "cancelled" {
				return db.CreateAttachmentRow{}, pgx.ErrNoRows
			}
			if agent.WorkspaceID != params.WorkspaceID || agent.ArchivedAt.Valid {
				return db.CreateAttachmentRow{}, pgx.ErrNoRows
			}
			principals = append(principals, projectaccess.RunPrincipals(task, agent.OwnerID)...)
			// A task with no human originator/accountable principal must not
			// collapse to the agent owner alone.
			if len(principals) == 0 || !principals[0].Valid {
				return db.CreateAttachmentRow{}, pgx.ErrNoRows
			}
		} else {
			userUUID, err := util.ParseUUID(requestUserID(r))
			if err != nil {
				return db.CreateAttachmentRow{}, pgx.ErrNoRows
			}
			principals = append(principals, userUUID)
		}
		seen := map[[16]byte]struct{}{}
		unique := principals[:0]
		for _, principal := range principals {
			if !principal.Valid {
				continue
			}
			if _, ok := seen[principal.Bytes]; ok {
				continue
			}
			seen[principal.Bytes] = struct{}{}
			unique = append(unique, principal)
		}
		if len(unique) == 0 {
			return db.CreateAttachmentRow{}, pgx.ErrNoRows
		}
		// Lock order is fixed as workspace -> project -> member ->
		// project_member. Member revocation takes a member row FOR UPDATE and
		// private-project removal takes a project_member row, so a revocation
		// either lands before these reads (and the upload is refused) or waits
		// until the attachment commits.
		lockedMembers, err := q.LockAttachmentAccessMembers(ctx, db.LockAttachmentAccessMembersParams{
			WorkspaceID: params.WorkspaceID,
			UserIds:     unique,
		})
		if err != nil {
			return db.CreateAttachmentRow{}, err
		}
		if len(lockedMembers) != len(unique) {
			return db.CreateAttachmentRow{}, pgx.ErrNoRows
		}
		if _, err := q.LockAttachmentAccessProjectMembers(ctx, db.LockAttachmentAccessProjectMembersParams{
			WorkspaceID: params.WorkspaceID,
			ProjectID:   projectID,
			UserIds:     unique,
		}); err != nil {
			return db.CreateAttachmentRow{}, err
		}
		hidden, err := projectaccess.ForPrincipals(ctx, q, params.WorkspaceID, unique...)
		if err != nil {
			return db.CreateAttachmentRow{}, err
		}
		if !hidden.CanSeeProject(projectID) {
			return db.CreateAttachmentRow{}, pgx.ErrNoRows
		}
		page, err := q.LabrastroGetBaselinePage(ctx, db.LabrastroGetBaselinePageParams{
			WorkspaceID: params.WorkspaceID,
			ID:          params.BaselinePageID,
		})
		if err != nil {
			return db.CreateAttachmentRow{}, err
		}
		if page.ArchivedAt.Valid || page.ProjectID != projectID {
			return db.CreateAttachmentRow{}, pgx.ErrNoRows
		}
		if params.BaselineRevisionID.Valid {
			revision, err := q.LabrastroGetBaselineRevision(ctx, db.LabrastroGetBaselineRevisionParams{
				WorkspaceID: params.WorkspaceID,
				ProjectID:   projectID,
				ID:          params.BaselineRevisionID,
			})
			if err != nil {
				return db.CreateAttachmentRow{}, err
			}
			if revision.PageID != page.ID {
				return db.CreateAttachmentRow{}, pgx.ErrNoRows
			}
		}
		return q.CreateAttachment(ctx, params)
	})
}

// attachmentInHiddenProject reports whether an attachment belongs to an issue,
// to a comment on an issue, or to an engineering-baseline page in one of the
// hidden projects. Every owner that resolves is checked: a row that carries
// more than one owner (legacy mixed rows) must not become readable through the
// more permissive one.
func (h *Handler) attachmentInHiddenProject(ctx context.Context, hidden projectaccess.Hidden, att db.Attachment) (bool, error) {
	if hidden.Empty() {
		return false, nil
	}
	hiddenProject := func(projectID pgtype.UUID) bool { return !hidden.CanSeeProject(projectID) }
	if att.IssueID.Valid {
		projectID, err := h.Queries.GetIssueProjectID(ctx, att.IssueID)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return false, err
		}
		if err == nil && hiddenProject(projectID) {
			return true, nil
		}
	}
	if att.CommentID.Valid {
		projectID, err := h.Queries.GetCommentIssueProjectID(ctx, att.CommentID)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return false, err
		}
		if err == nil && hiddenProject(projectID) {
			return true, nil
		}
	}
	if att.BaselinePageID.Valid {
		page, err := h.Queries.LabrastroGetBaselinePage(ctx, db.LabrastroGetBaselinePageParams{WorkspaceID: att.WorkspaceID, ID: att.BaselinePageID})
		if errors.Is(err, pgx.ErrNoRows) {
			// A page-bound row whose page is gone is an orphan; never expose it.
			return true, nil
		}
		if err != nil {
			return false, err
		}
		if hiddenProject(page.ProjectID) {
			return true, nil
		}
	}
	return false, nil
}

func (h *Handler) requireAttachmentVisibleWithNotFound(w http.ResponseWriter, r *http.Request, workspaceID string, att db.Attachment, notFound string) bool {
	if !att.IssueID.Valid && !att.CommentID.Valid && !att.BaselinePageID.Valid {
		// Outside any issue (docs, chat): a guest (MUL-9420) sees nothing
		// outside its projects, except what it uploaded itself, such as an
		// image in a comment it has not posted yet.
		userID := requestUserID(r)
		ownUpload := att.UploaderType == "member" && uuidToString(att.UploaderID) == userID
		if !ownUpload && h.isGuest(r, workspaceID, userID) {
			writeError(w, http.StatusNotFound, notFound)
			return false
		}
		return true
	}
	hidden, ok := h.requestHiddenProjects(w, r, workspaceID)
	if !ok {
		return false
	}
	inHidden, err := h.attachmentInHiddenProject(r.Context(), hidden, att)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to resolve project access")
		return false
	}
	if inHidden {
		writeError(w, http.StatusNotFound, notFound)
		return false
	}
	return true
}
