package handler

import (
	"context"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) publishCreatedComment(issue db.Issue, created db.CreateCommentRow, resp CommentResponse, authorType, authorID string) {
	createdPayload := map[string]any{
		"comment":             resp,
		"issue_title":         issue.Title,
		"issue_assignee_type": textToPtr(issue.AssigneeType),
		"issue_assignee_id":   uuidToPtr(issue.AssigneeID),
		"issue_status":        issue.Status,
		"issue_revision":      created.IssueRevision,
	}
	service.AddCommentIssueTouch(createdPayload, created.IssueUpdatedAt, created.IssueLastActivityAt)
	h.publish(protocol.EventCommentCreated, uuidToString(issue.WorkspaceID), authorType, authorID, createdPayload)
}

func invalidateCommentTips(ctx context.Context, q *db.Queries, workspaceID, commentID pgtype.UUID) ([]db.LabrastroIssueTip, error) {
	return q.LabrastroYSKInvalidateComment(ctx, db.LabrastroYSKInvalidateCommentParams{WorkspaceID: workspaceID, AnchorCommentID: commentID})
}
