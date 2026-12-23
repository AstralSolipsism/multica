package handler

import (
	"net/http"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/pkg/agent"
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

func (h *Handler) applyAgentThinkingUpdate(w http.ResponseWriter, r *http.Request, req UpdateAgentRequest, existing db.Agent, targetRuntimeID pgtype.UUID, targetProvider string, params *db.UpdateAgentParams) (bool, bool) {
	// thinking_level handling (MUL-2339). Tri-state semantics:
	//   - field omitted  → leave column alone (COALESCE narg), but if a
	//     runtime change in this same request would make the *existing*
	//     value invalid for the new provider's fixed enum or token syntax,
	//     reject 400. Exact dynamic-catalog compatibility is daemon-owned.
	//     (A stored "_adapt" never reaches this branch: clearLegacyThinkingLevel
	//     already turned it into an explicit clear.)
	//   - field set to "" → explicit clear (run ClearAgentThinkingLevel post-update)
	//   - field set to value → validate against the target runtime's fixed enum
	//     or dynamic-token syntax; reject literal-invalid with 400. Per-model
	//     combination checks run in the daemon at execution time, not here.
	shouldClearThinkingLevel := false
	if req.ThinkingLevel != nil {
		value := *req.ThinkingLevel
		if value == "" {
			shouldClearThinkingLevel = true
		} else {
			// Need the target runtime's provider to validate. Re-fetch only when
			// we haven't already loaded it above (i.e. the request didn't change
			// runtime_id), to keep the no-change path one DB roundtrip.
			provider := targetProvider
			if provider == "" {
				var ok bool
				provider, ok = h.resolveAgentProvider(r, existing.WorkspaceID, targetRuntimeID)
				if !ok {
					writeError(w, http.StatusInternalServerError, "failed to resolve runtime for thinking_level validation")
					return false, false
				}
			}
			if !agent.IsKnownThinkingValue(provider, value) {
				writeError(w, http.StatusBadRequest, thinkingLevelRejection(provider, value))
				return false, false
			}
			switch h.acpThinkingDecision(r.Context(), provider, targetRuntimeID, effectiveModelValue(*params, existing), value) {
			case acpEffortAbsent:
				writeError(w, http.StatusBadRequest, thinkingCapabilityRejection(provider))
				return false, false
			case acpEffortUnknown:
				writeError(w, http.StatusBadRequest, thinkingCapabilityUnknownRejection(provider))
				return false, false
			}
			params.ThinkingLevel = pgtype.Text{String: value, Valid: true}
		}
	} else if req.RuntimeID != nil && existing.ThinkingLevel.Valid && existing.ThinkingLevel.String != "" {
		// Runtime is changing but the caller didn't touch thinking_level.
		// If the existing value is not in the new provider's enum at all,
		// preserving it would smuggle a literal-invalid token to the daemon.
		// Hold the same line as the explicit-set path: always 400 on
		// literal-invalid, never silently coerce. The caller can either
		// pass `thinking_level: ""` to clear or pick a value valid for the
		// new runtime.
		provider := targetProvider
		if provider == "" {
			var ok bool
			provider, ok = h.resolveAgentProvider(r, existing.WorkspaceID, targetRuntimeID)
			if !ok {
				writeError(w, http.StatusInternalServerError, "failed to resolve runtime for thinking_level validation")
				return false, false
			}
		}
		if !agent.IsKnownThinkingValue(provider, existing.ThinkingLevel.String) {
			writeError(w, http.StatusBadRequest, existingThinkingLevelRejection(provider, existing.ThinkingLevel.String))
			return false, false
		}
		switch h.acpThinkingDecision(r.Context(), provider, targetRuntimeID, effectiveModelValue(*params, existing), existing.ThinkingLevel.String) {
		case acpEffortAbsent:
			writeError(w, http.StatusBadRequest, existingThinkingCapabilityRejection(provider, existing.ThinkingLevel.String))
			return false, false
		case acpEffortUnknown:
			writeError(w, http.StatusBadRequest, existingThinkingCapabilityUnknownRejection(provider, existing.ThinkingLevel.String))
			return false, false
		}
	}
	return shouldClearThinkingLevel, true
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
