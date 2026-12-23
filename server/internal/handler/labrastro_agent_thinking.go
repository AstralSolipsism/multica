package handler

import (
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// legacyThinkingLevelAdapt is the reserved value the retired adaptive mode
// stored in thinking_level (OL-1846). Rows may still carry it: a claim hands
// the daemon the runtime default in its place, and any agent update clears it
// instead of validating it like a level.
const legacyThinkingLevelAdapt = "_adapt"

// clearLegacyThinkingLevel turns an omitted thinking_level into an explicit
// clear while the row still carries the retired "_adapt", so every check in
// the update judges the value the row lands on. An explicit "_adapt" is left
// as sent and rejected like any unknown level.
func clearLegacyThinkingLevel(req *UpdateAgentRequest, existing db.Agent) {
	if req.ThinkingLevel == nil && existing.ThinkingLevel.String == legacyThinkingLevelAdapt {
		req.ThinkingLevel = new(string)
	}
}

func trimAgentTaskSnapshotResults(resp []AgentTaskResponse) {
	// Snapshot consumers (presence + Squad hover) never read a task's full
	// execution output, and the row set can carry ~100KB of it. Nil it here
	// only — taskToResponse stays untouched for the history/claim paths that
	// do serve `result`. The field keeps its key with a null value so the
	// front-end zod schema (result: z.unknown().default(null)) is satisfied.
	for i := range resp {
		resp[i].Result = nil
	}
}
