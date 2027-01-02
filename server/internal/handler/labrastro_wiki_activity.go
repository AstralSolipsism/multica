package handler

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/followup"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// The original input identifies an investigation across retries.
// Answers and citations stay on the project-scoped Wiki read.
type wikiCheckSource struct {
	ProjectID string   `json:"project_id"`
	Title     string   `json:"title"`
	InputID   string   `json:"input_id"`
	Reasons   []string `json:"reasons"`
}

// Agent history and the workspace snapshot share the same project visibility rules.
func (h *Handler) applyProjectTaskVisibility(r *http.Request, workspaceID string, tasks []db.AgentTaskQueue, resp []AgentTaskResponse, includeUsage bool) error {
	if err := h.redactHiddenProjectTasks(r, workspaceID, tasks, resp); err != nil {
		return err
	}
	var ids []pgtype.UUID
	index := make(map[pgtype.UUID]int)
	for i := range tasks {
		if wiki, check := service.WikiChatTurn(&tasks[i]); !wiki || !check {
			continue
		}
		// The scheduler uses the session owner for authorization. They did
		// not ask a question. Do not expose chat content even to that owner.
		resp[i].Attribution, resp[i].TriggerSummary, resp[i].Error = nil, nil, nil
		index[tasks[i].ID] = i
		ids = append(ids, tasks[i].ID)
	}
	if len(ids) == 0 {
		return nil
	}
	if actor, err := engineeringActor(r); err != nil || actor.kind != "member" {
		return nil
	}
	hidden, err := h.hiddenProjects(r, workspaceID)
	if err != nil {
		return err
	}
	rows, err := h.Queries.ListWikiCheckSources(r.Context(), db.ListWikiCheckSourcesParams{
		WorkspaceID: parseUUID(workspaceID), TaskIds: ids, HiddenIds: hidden.Param(),
	})
	if err != nil {
		return err
	}
	ids = ids[:0]
	for _, row := range rows {
		i := index[row.ID]
		var turn followup.WikiTurn
		if json.Unmarshal(tasks[i].Context, &turn) != nil || len(turn.Sources) == 0 {
			continue
		}
		source := &wikiCheckSource{ProjectID: row.ProjectID.String(), Title: row.Title, InputID: row.ChatInputTaskID.String(), Reasons: []string{}}
		for _, event := range turn.Events {
			kind, _, _ := strings.Cut(event, ":")
			if kind == "page" {
				kind = "revision"
			}
			switch kind {
			case "revision", "link", "delivery", "history":
				if !slices.Contains(source.Reasons, kind) {
					source.Reasons = append(source.Reasons, kind)
				}
			}
		}
		resp[i].WikiCheck = source
		if !includeUsage {
			ids = append(ids, row.ID)
		}
	}
	if len(ids) > 0 {
		// Display-only usage is optional. Explicit accounting requests load
		// the whole page in ListAgentTasks and propagate any read error.
		_ = h.hydrateAgentTaskUsage(r.Context(), ids, resp)
	}
	return nil
}
