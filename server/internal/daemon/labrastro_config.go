package daemon

import (
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/jev"
	"github.com/multica-ai/multica/server/internal/daemon/jevsample"
)

func loadLabrastroConfig() (Config, error) {
	// Plan-quota collectors (ZenMux removed in OL-1205 scenario 3).
	kimiQuotaInterval, err := durationFromEnv("MULTICA_KIMI_QUOTA_POLL_INTERVAL", defaultPlanQuotaPollInterval)
	if err != nil {
		return Config{}, err
	}
	ompQuotaInterval, err := durationFromEnv("MULTICA_OMP_QUOTA_POLL_INTERVAL", defaultPlanQuotaPollInterval)
	if err != nil {
		return Config{}, err
	}

	// Jev decision engine (OL-992 S1-3). Secrets stay daemon-local: read
	// from the environment only, never logged, never serialized.
	jevDisabled := boolFromEnv("MULTICA_JEV_DISABLED", false)
	jevTimeoutMS, err := intFromEnv("MULTICA_JEV_TIMEOUT_MS", int(jev.DefaultTimeout/time.Millisecond))
	if err != nil {
		return Config{}, err
	}
	jevTimeout := time.Duration(jevTimeoutMS) * time.Millisecond
	jevSourceEnv := jev.SourceEnv{
		OpenCodeAPIKey:       os.Getenv("MULTICA_JEV_OPENCODE_API_KEY"),
		DashScopeAPIKey:      os.Getenv("MULTICA_JEV_DASHSCOPE_API_KEY"),
		DashScopeWorkspaceID: os.Getenv("MULTICA_JEV_DASHSCOPE_WORKSPACE_ID"),
		DashScopeRegion:      os.Getenv("MULTICA_JEV_DASHSCOPE_REGION"),
		SelfHostedURL:        os.Getenv("MULTICA_JEV_SELF_HOSTED_URL"),
		SelfHostedModel:      os.Getenv("MULTICA_JEV_SELF_HOSTED_MODEL"),
		SelfHostedAPIKey:     os.Getenv("MULTICA_JEV_SELF_HOSTED_API_KEY"),
	}
	jevSources := jev.ResolveSources(envOrDefault("MULTICA_JEV_SOURCES", jev.DefaultSources), jevSourceEnv)
	jevCollectDir := strings.TrimSpace(os.Getenv("MULTICA_JEV_COLLECT_DIR"))
	jevCollectMaxMB, err := intFromEnv("MULTICA_JEV_COLLECT_MAX_MB", jevsample.DefaultMaxMB)
	if err != nil {
		return Config{}, err
	}
	// Non-positive or overflowing values would silently disable the cap
	// (non-positive maxBytes means unlimited in the collector), so reject
	// them: a cap the operator asked for must actually hold. 1<<43 MB is
	// the first value whose <<20 shift overflows int64, so the valid range
	// is [1, 1<<43-1].
	if jevCollectMaxMB <= 0 || int64(jevCollectMaxMB) >= int64(1)<<43 {
		return Config{}, fmt.Errorf("MULTICA_JEV_COLLECT_MAX_MB: invalid value %d: must be between 1 and %d", jevCollectMaxMB, (int64(1)<<43)-1)
	}
	return Config{
		PlanQuotaKimiInterval: kimiQuotaInterval,
		PlanQuotaOmpInterval:  ompQuotaInterval,
		JevDisabled:           jevDisabled,
		JevSources:            jevSources,
		JevTimeout:            jevTimeout,
		JevSourceEnv:          jevSourceEnv,
		JevCollectDir:         jevCollectDir,
		JevCollectMaxBytes:    int64(jevCollectMaxMB) << 20,
	}, nil
}
