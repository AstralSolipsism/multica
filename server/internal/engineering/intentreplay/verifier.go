package intentreplay

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/engineering/intentmodel"
)

// The verifier has no scheduler, ledger, agent credentials or verdict API.
// The caller owns the attempt. Disconnecting cancels the active tool.
func Verifier() http.Handler {
	id := uuid.NewString()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 16<<20))
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		rt := Runtime{
			ID: id, Environment: environment(),
			Tools: toolchain([]string{"java"}, os.Getenv("VDMJ_JAR")),
			Quint: toolchain([]string{"node", "quint"}),
		}
		w.Header().Set("Intent-Request", Digest(raw))
		if r.URL.Path == "/runtime" {
			json.NewEncoder(w).Encode(rt)
			return
		}
		var job invocation
		if !strict(raw, &job) || job.Runtime != rt || job.Token == "" {
			w.WriteHeader(http.StatusConflict)
			return
		}
		switch r.URL.Path {
		case "/evaluate":
			model, err := intentmodel.Evaluate(r.Context(), job.Input)
			if err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			w.Write(model)
		case "/collect":
			var req collectionRequest
			if !strict(job.Input, &req) || uuid.Validate(req.Workspace) != nil || uuid.Validate(req.Project) != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			limit := ExecutionLimits([]string{"implementation"})
			ctx, cancel := context.WithTimeout(r.Context(), time.Duration(limit.Wall)*time.Millisecond)
			defer cancel()
			capture, err := collect(ctx, req, limit)
			if err != nil {
				capture = Capture{Failure: "isolated_replay_failed"}
			}
			json.NewEncoder(w).Encode(capture)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
}
