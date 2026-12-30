package service

import (
	"encoding/json"

	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// ChatTaskAudience mirrors GetTaskMessageReportTarget. A Wiki session is
// shared across members and can change hands, but each turn stays private
// to its original requester. Automated checks have no chat notification.
func ChatTaskAudience(task db.AgentTaskQueue, creator string) (owner string, wikiCheck bool) {
	if wiki, check := WikiChatTurn(&task); wiki {
		return util.UUIDToString(task.OriginatorUserID), check
	}
	return creator, false
}

// WikiChatTurn reports whether a chat task is a Wiki turn and whether it is
// an automated check. Retries inherit the same task context.
func WikiChatTurn(task *db.AgentTaskQueue) (wiki, check bool) {
	var turn struct {
		Project string `json:"wiki_project_id"`
		Check   bool   `json:"check"`
	}
	if !task.ChatSessionID.Valid || len(task.Context) == 0 || json.Unmarshal(task.Context, &turn) != nil {
		return false, false
	}
	return turn.Project != "", turn.Check
}
