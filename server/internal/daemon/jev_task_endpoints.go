package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/jev"
)

// authenticatedTaskEndpoint binds the health route to the active task credential
// before handing the authenticated task ID to the endpoint.
func (d *Daemon) authenticatedTaskEndpoint(action string, serve func(http.ResponseWriter, *http.Request, string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		task, auth := d.activeRepoCheckoutTask(r)
		if auth != repoCheckoutAuthOK {
			if action == "thinking decision" {
				reason := "no_credential"
				if auth == repoCheckoutAuthUnknownCredential {
					reason = "unknown_credential"
				}
				d.logger.Warn("thinking decision rejected", "reason", reason)
			}
			http.Error(w, action+" requires an active task credential", http.StatusUnauthorized)
			return
		}
		if taskIDFromRequest(r) != task.TaskID {
			http.Error(w, "task id does not match the credential", http.StatusForbidden)
			return
		}
		serve(w, r, task.TaskID)
	}
}

func (d *Daemon) jevEvaluateHandler() http.HandlerFunc {
	return d.authenticatedTaskEndpoint("evaluation", func(w http.ResponseWriter, r *http.Request, _ string) {
		req, err := jev.DecodeEvaluation(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		result := jev.EvaluationResult{Reason: jev.ReasonDisabled}
		if d.jevClient != nil {
			result = d.jevClient.Evaluate(ctx, req)
		}
		result.DaemonVersion = d.cfg.CLIVersion
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
	})
}

// thinkingDecisionHandler serves POST /tasks/{task_id}/thinking-decision.
func (d *Daemon) thinkingDecisionHandler() http.HandlerFunc {
	return d.authenticatedTaskEndpoint("thinking decision", func(w http.ResponseWriter, r *http.Request, taskID string) {
		run, ok := d.stepEffort.get(taskID)
		if !ok {
			// The run never registered (step effort off) or already ended.
			var disabled bool
			writeThinkingDecision(w, thinkingDecisionResponse{Enabled: &disabled})
			return
		}
		var req thinkingDecisionRequest
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
			http.Error(w, "invalid request body: "+err.Error(), http.StatusBadRequest)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		writeThinkingDecision(w, run.decide(ctx, req))
	})
}
