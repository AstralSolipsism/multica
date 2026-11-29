package main

import (
	"log/slog"
	"net"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/redis/go-redis/v9"

	"github.com/multica-ai/multica/server/internal/handler"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/util/secretbox"
)

func configureQuotaSourceEncryption(h *handler.Handler) {
	// User-registered subscription credentials (OL-1205 scenario 3) get
	// their own domain key, same pattern as VCS/Lark: absent key leaves the
	// write endpoints 503 and polling skipped, everything else running.
	if qsKey, err := secretbox.LoadKey("MULTICA_QUOTA_SOURCE_SECRET_KEY"); err == nil {
		if box, err := secretbox.New(qsKey); err != nil {
			slog.Error("quota source: secretbox.New failed; quota sources disabled", "error", err)
		} else {
			h.QuotaSourceBox = box
			slog.Info("quota source encryption enabled")
		}
	} else {
		slog.Info("quota sources disabled (MULTICA_QUOTA_SOURCE_SECRET_KEY not set)")
	}
}

func mountPublicLabrastroRoutes(r chi.Router, h *handler.Handler) {
	r.Post("/api/media/jobs/{id}/output", h.UploadMediaOutput)
	r.Get("/api/media/jobs/{id}/status", h.MediaAttemptStatus)
	r.Get("/api/media/jobs/{id}/inputs/{attachmentID}", h.DownloadMediaInput)

	// Preview launch handles the browser's initial cross-site navigation
	// before requiring authentication. The tunnel rendezvous verifies the
	// one-time credential sent to an already authenticated daemon socket.
	r.Get("/api/environment-proxy/{environmentId}/launch", h.LaunchEnvironmentProxy)
	r.Get("/api/daemon/runtimes/{runtimeId}/environment-tunnel/{streamId}", h.ConnectEnvironmentTunnel)
}

func mountDaemonMediaRoutes(r chi.Router, h *handler.Handler) {
	r.Post("/media/claim", h.ClaimMediaJob)
	r.Post("/media/result", h.ReportMediaJob)
}

func mountRuntimeQuotaPush(r chi.Router, h *handler.Handler, rdb redis.UniversalClient, trustedProxies []*net.IPNet) {
	// External plan-quota push (BYO reporter extension surface): a
	// reporter outside the daemon publishes a runtime's provider
	// rate-limit snapshot here; daemon heartbeats carry the same shape
	// as plan_quota. Newer observed_at wins across both sources. Write
	// access is restricted to the runtime's own daemon token or the
	// runtime owner's user token, and the route is per-IP rate limited
	// on top of DaemonAuth.
	r.With(middleware.RateLimit(rdb, envPositiveInt("RATE_LIMIT_RUNTIME_QUOTA_PUSH", 60), time.Minute, trustedProxies)).
		Post("/runtimes/{runtimeId}/quota", h.ReportRuntimeQuota)
}

func mountUserQuotaSourceRoutes(r chi.Router, h *handler.Handler) {
	// User-scoped subscription quota sources (OL-1205 scenario 3).
	// Human-only: an agent task token or cloud PAT authenticates as its
	// owner and must not read or write subscription credentials.
	r.Route("/api/me/quota-sources", func(r chi.Router) {
		r.With(handler.RequireHumanActor).Get("/", h.ListQuotaSources)
		r.With(handler.RequireHumanActor).Post("/", h.CreateQuotaSource)
		r.Route("/{id}", func(r chi.Router) {
			r.With(handler.RequireHumanActor).Patch("/", h.UpdateQuotaSource)
			r.With(handler.RequireHumanActor).Delete("/", h.DeleteQuotaSource)
			r.With(handler.RequireHumanActor).Post("/refresh", h.RefreshQuotaSource)
		})
	})
}

func mountUserMediaRoutes(r chi.Router, h *handler.Handler) {
	r.Post("/api/media/jobs", h.CreateMediaJob)
	r.Get("/api/media/jobs/{id}", h.GetMediaJob)
	r.Post("/api/media/jobs/{id}/cancel", h.CancelMediaJob)
}
