package handler

import (
	"context"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// A chat turn and everything it produces are private to the turn's owner:
// the transcript, the reply in result, and the failure text in error. Task
// lists stay workspace-wide because presence and workload views count every
// run, so they keep a foreign chat task's row and drop only its content.

// redactForeignChatTaskContent clears the content of every chat task in resp
// that viewerID did not start. tasks[i] must be the row behind resp[i]. A chat
// task whose session can no longer be resolved is treated as foreign.
func (h *Handler) redactForeignChatTaskContent(ctx context.Context, viewerID string, tasks []db.AgentTaskQueue, resp []AgentTaskResponse) error {
	if run, ok := middleware.TaskRunFromContext(ctx); ok && run.IsolatedWikiTurn {
		viewerID = ""
	}
	seen := map[pgtype.UUID]bool{}
	var sessionIDs []pgtype.UUID
	for _, t := range tasks {
		if t.ChatSessionID.Valid && !seen[t.ChatSessionID] {
			seen[t.ChatSessionID] = true
			sessionIDs = append(sessionIDs, t.ChatSessionID)
		}
	}
	if len(sessionIDs) == 0 {
		return nil
	}
	rows, err := h.Queries.ListChatSessionCreators(ctx, sessionIDs)
	if err != nil {
		return err
	}
	creators := make(map[pgtype.UUID]pgtype.UUID, len(rows))
	for _, row := range rows {
		creators[row.ID] = row.CreatorID
	}
	for i, t := range tasks {
		if !t.ChatSessionID.Valid {
			continue
		}
		if creator, ok := creators[t.ChatSessionID]; ok && viewerID != "" {
			if owner, _ := service.ChatTaskAudience(t, uuidToString(creator)); owner == viewerID {
				continue
			}
		}
		resp[i].Result = nil
		resp[i].Error = nil
	}
	return nil
}
