package handler

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/pkg/agent"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// adaptThinkingRejection validates the reserved mode separately from native
// tokens. ACP runtimes need evidence for the selected (or catalog default)
// model, not merely another model in the same catalog with an effort dial.
func (h *Handler) adaptThinkingRejection(ctx context.Context, provider string, runtimeID pgtype.UUID, model string) string {
	if !agent.ThinkingControlSupported(provider) {
		return thinkingCapabilityRejection(provider)
	}
	if agent.ThinkingRequiresExplicitModel(provider) && strings.TrimSpace(model) == "" {
		return thinkingNeedsExplicitModelRejection(provider)
	}
	if !agent.UsesACPCatalogThinking(provider) {
		return ""
	}
	snapshot := h.cachedModelCatalog(ctx, uuidToString(runtimeID))
	if snapshot == nil {
		return thinkingCapabilityUnknownRejection(provider)
	}
	for _, m := range snapshot.Models {
		if m.ID != model && !(model == "" && m.Default) {
			continue
		}
		if m.Thinking != nil {
			levels := make([]agent.ThinkingLevel, 0, len(m.Thinking.SupportedLevels))
			for _, level := range m.Thinking.SupportedLevels {
				levels = append(levels, agent.ThinkingLevel(level))
			}
			if len(agent.AdaptThinkingCandidates(levels)) >= 2 {
				return ""
			}
		}
		break
	}
	return fmt.Sprintf("thinking_level %q requires at least two reasoning effort candidates for model %q on runtime %q; choose a supported model or leave thinking_level empty to use the runtime default", agent.ThinkingLevelAdapt, model, provider)
}

func (h *Handler) applyAgentThinkingUpdate(w http.ResponseWriter, r *http.Request, req UpdateAgentRequest, existing db.Agent, targetRuntimeID pgtype.UUID, targetProvider string, params *db.UpdateAgentParams) (bool, bool) {
	// thinking_level handling (MUL-2339). Tri-state semantics:
	//   - field omitted  → leave column alone (COALESCE narg), but if a
	//     runtime change in this same request would make the *existing*
	//     value invalid for the new provider's fixed enum or token syntax,
	//     reject 400. Exact dynamic-catalog compatibility is daemon-owned.
	//   - field set to "" → explicit clear (run ClearAgentThinkingLevel post-update)
	//   - field set to value → validate against the target runtime's fixed enum
	//     or dynamic-token syntax; reject literal-invalid with 400. Per-model
	//     combination checks run in the daemon at execution time, not here.
	// Reserved adaptive mode uses its own eligibility check and clears an
	// implicit carry-over when the runtime/model selection no longer allows it.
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
			if value == agent.ThinkingLevelAdapt {
				if rejection := h.adaptThinkingRejection(r.Context(), provider, targetRuntimeID, effectiveModelValue(*params, existing)); rejection != "" {
					writeError(w, http.StatusBadRequest, rejection)
					return false, false
				}
			} else if !agent.IsKnownThinkingValue(provider, value) {
				writeError(w, http.StatusBadRequest, thinkingLevelRejection(provider, value))
				return false, false
			}
			if value != agent.ThinkingLevelAdapt {
				switch h.acpThinkingDecision(r.Context(), provider, targetRuntimeID, effectiveModelValue(*params, existing), value) {
				case acpEffortAbsent:
					writeError(w, http.StatusBadRequest, thinkingCapabilityRejection(provider))
					return false, false
				case acpEffortUnknown:
					writeError(w, http.StatusBadRequest, thinkingCapabilityUnknownRejection(provider))
					return false, false
				}
			}
			params.ThinkingLevel = pgtype.Text{String: value, Valid: true}
		}
	} else if existing.ThinkingLevel.String == agent.ThinkingLevelAdapt {
		// Adaptive mode belongs to the runtime/model pair it was enabled on.
		// An explicit new choice above is validated; an implicit carry-over is
		// cleared on a runtime move or when the new model cannot support it.
		if targetRuntimeID != existing.RuntimeID {
			shouldClearThinkingLevel = true
		} else if params.Model.Valid && params.Model.String != existing.Model.String {
			provider := targetProvider
			if provider == "" {
				var ok bool
				provider, ok = h.resolveAgentProvider(r, existing.WorkspaceID, targetRuntimeID)
				if !ok {
					writeError(w, http.StatusInternalServerError, "failed to resolve runtime for thinking_level validation")
					return false, false
				}
			}
			shouldClearThinkingLevel = h.adaptThinkingRejection(r.Context(), provider, targetRuntimeID, effectiveModelValue(*params, existing)) != ""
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
