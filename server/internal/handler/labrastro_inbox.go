package handler

import (
	"context"
	"net/http"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) listGroupedInbox(w http.ResponseWriter, r *http.Request, wsUUID pgtype.UUID, userID string, hidden projectaccess.Hidden) {
	items, err := runInboxRead(r.Context(), h, "list", func(ctx context.Context, q *db.Queries) ([]db.ListGroupedInboxItemsRow, error) {
		return q.ListGroupedInboxItems(ctx, db.ListGroupedInboxItemsParams{
			WorkspaceID:      wsUUID,
			RecipientType:    "member",
			RecipientID:      parseUUID(userID),
			HiddenProjectIds: hidden.Param(),
		})
	})
	if err != nil {
		writeInboxReadError(w, err, "failed to list inbox")
		return
	}
	issuePrefix := h.getIssuePrefix(r.Context(), wsUUID)
	resp := make([]InboxItemResponse, len(items))
	for i, item := range items {
		resp[i] = inboxRowToResponse(db.ListInboxItemsRow(item), issuePrefix)
	}
	writeJSON(w, http.StatusOK, resp)
}
