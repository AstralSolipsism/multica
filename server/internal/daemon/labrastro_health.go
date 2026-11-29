package daemon

import (
	"context"
	"net/http"
	"strings"
)

type healthAntigravityQuota struct {
	LastAttemptAt  string `json:"last_attempt_at,omitempty"`
	LastSuccessAt  string `json:"last_success_at,omitempty"`
	LastSkipReason string `json:"last_skip_reason,omitempty"`
}

type taskIDContextKey struct{}

// taskEndpointsHandler routes the /tasks/... paths on the health server:
// per-step effort selection and generic task evaluations.
func (d *Daemon) taskEndpointsHandler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// Path shape: /tasks/{task_id}/thinking-decision
		rest := strings.TrimPrefix(r.URL.Path, "/tasks/")
		taskID, action, ok := strings.Cut(rest, "/")
		if !ok || taskID == "" {
			http.NotFound(w, r)
			return
		}
		switch action {
		case "jev-evaluate":
			d.jevEvaluateHandler().ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), taskIDContextKey{}, taskID)))
		case "thinking-decision":
			d.thinkingDecisionHandler().ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), taskIDContextKey{}, taskID)))
		default:
			http.NotFound(w, r)
		}
	}
}

func taskIDFromRequest(r *http.Request) string {
	id, _ := r.Context().Value(taskIDContextKey{}).(string)
	return id
}
