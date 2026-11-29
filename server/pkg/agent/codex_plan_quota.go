package agent

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

type codexRawRateLimitWindow struct {
	UsedPercent   *float64 `json:"used_percent"`
	WindowMinutes *int64   `json:"window_minutes"`
	ResetsAt      *int64   `json:"resets_at"`
}

type codexRawRateLimits struct {
	Primary   *codexRawRateLimitWindow `json:"primary"`
	Secondary *codexRawRateLimitWindow `json:"secondary"`
}

func codexRateLimitWindowReported(w *codexRawRateLimitWindow) bool {
	return w != nil && (w.UsedPercent != nil || w.WindowMinutes != nil || w.ResetsAt != nil)
}

func codexRateLimitsUsable(raw *codexRawRateLimits) bool {
	return raw != nil && (codexRateLimitWindowReported(raw.Primary) || codexRateLimitWindowReported(raw.Secondary))
}

// codexRateLimitsToPlanQuota converts Codex's raw rate-limit snapshot into
// the daemon-to-server plan-quota wire shape. Windows the snapshot does not
// carry are skipped (never zero-filled); the status flips to "limited" as
// soon as any window reports full utilization. Nil in, nil out — and a
// snapshot with no usable windows is also nil, so Result.PlanLimits stays
// absent when Codex reported nothing meaningful.
func codexRateLimitsToPlanQuota(raw *codexRawRateLimits, observedAt time.Time) *protocol.RuntimePlanQuota {
	if raw == nil {
		return nil
	}
	quota := &protocol.RuntimePlanQuota{
		Provider:   "codex",
		Status:     protocol.PlanQuotaStatusOK,
		ObservedAt: observedAt.Unix(),
		Source:     protocol.PlanQuotaSourceDaemon,
	}
	limited := false
	appendWindow := func(name string, w *codexRawRateLimitWindow) {
		if !codexRateLimitWindowReported(w) {
			// An all-empty window carries no information; adding it would
			// render as a real-but-blank window downstream.
			return
		}
		if w.UsedPercent != nil && *w.UsedPercent >= 100 {
			limited = true
		}
		quota.Windows = append(quota.Windows, protocol.RuntimePlanQuotaWindow{
			Name:          name,
			UsedPercent:   w.UsedPercent,
			WindowMinutes: w.WindowMinutes,
			ResetsAt:      w.ResetsAt,
		})
	}
	appendWindow("primary", raw.Primary)
	appendWindow("secondary", raw.Secondary)
	if len(quota.Windows) == 0 {
		return nil
	}
	if limited {
		quota.Status = protocol.PlanQuotaStatusLimited
	}
	return quota
}

// codexResultUsageMap resolves a Codex result's model and usage without trading
// one provider signal for another. JSON-RPC usage is authoritative when present;
// the session log fills only a missing model. Session usage is used only when the
// JSON-RPC path reported no tokens. A default-model run therefore remains
// attributable instead of being stored as "unknown".
func codexResultUsageMap(startTime time.Time, codexHome, threadID string, resumed bool, model string, usage TokenUsage, liveRateLimits *codexRawRateLimits) (map[string]TokenUsage, *codexRawRateLimits) {
	usageEmpty := usage.InputTokens == 0 && usage.OutputTokens == 0 &&
		usage.CacheReadTokens == 0 && usage.CacheWriteTokens == 0
	var scanned *codexSessionUsage
	if usageEmpty || model == "" || !codexRateLimitsUsable(liveRateLimits) {
		scanned = scanCodexSessionUsage(startTime, codexHome, threadID, resumed)
	}
	if usageEmpty && scanned != nil {
		usage = scanned.usage
	}
	if model == "" && scanned != nil {
		model = scanned.model
	}
	var scannedRateLimits *codexRawRateLimits
	if scanned != nil {
		scannedRateLimits = scanned.rateLimits
	}
	if usage.InputTokens == 0 && usage.OutputTokens == 0 && usage.CacheReadTokens == 0 && usage.CacheWriteTokens == 0 {
		return nil, scannedRateLimits
	}
	if model == "" {
		model = "unknown"
	}
	return map[string]TokenUsage{model: usage}, scannedRateLimits
}

// payloadRateLimits returns the event's rate-limit snapshot, preferring the
// current payload-level position over the legacy info-nested one. The first
// usable snapshot wins; a snapshot that fails to decode or reports no window
// (JSON null included) yields nil so the caller keeps the previous usable
// snapshot instead of erasing it.
func (evt *codexSessionTokenCount) payloadRateLimits() *codexRawRateLimits {
	if evt == nil || evt.Payload == nil {
		return nil
	}
	positions := []json.RawMessage{evt.Payload.RateLimits}
	if evt.Payload.Info != nil {
		positions = append(positions, evt.Payload.Info.RateLimits)
	}
	for _, raw := range positions {
		if len(raw) == 0 {
			continue
		}
		var limits codexRawRateLimits
		if err := json.Unmarshal(raw, &limits); err != nil || !codexRateLimitsUsable(&limits) {
			continue
		}
		return &limits
	}
	return nil
}

func (c *codexClient) captureTokenCountRateLimits(msg map[string]any) {
	// Legacy token_count events carry the account rate-limit snapshot at
	// payload level, NEXT TO info (codex >= 0.153); older builds nested
	// it at info.rate_limits. Check the sibling first, fall back to the
	// nested position. The shape crosses a map[string]any boundary, so a
	// JSON round-trip into the typed struct is the cheap safe parse; a
	// missing or malformed object leaves the previous snapshot in place.
	// So does a snapshot that decodes but reports no window (JSON null
	// included): codex emits rate_limits:null when it has nothing to
	// report, which is "not reported this event", not a retraction of the
	// quota state captured earlier in the run.
	raw, ok := msg["rate_limits"]
	if !ok || raw == nil {
		if info, isMap := msg["info"].(map[string]any); isMap {
			raw, ok = info["rate_limits"]
		}
	}
	if ok && raw != nil {
		var limits codexRawRateLimits
		if data, err := json.Marshal(raw); err == nil {
			if err := json.Unmarshal(data, &limits); err == nil && codexRateLimitsUsable(&limits) {
				c.usageMu.Lock()
				c.rawRateLimits = &limits
				c.usageMu.Unlock()
			}
		}
	}
}

func (c *codexClient) codexUsageAndPlanQuota(startTime time.Time, codexHome, threadID string, resumed bool, model string, usage TokenUsage) (map[string]TokenUsage, *protocol.RuntimePlanQuota) {
	// The live token_count capture is this turn's newest rate-limit snapshot.
	c.usageMu.Lock()
	liveRateLimits := c.rawRateLimits
	c.usageMu.Unlock()
	// Codex sometimes omits usage from JSON-RPC notifications, and can also
	// omit the configured model when the agent relies on Codex's default.
	// Scan the per-task session JSONL for either missing value. Session usage
	// is only a fallback, so it must never replace a JSON-RPC usage sample.
	taskCodexHome := strings.TrimSpace(codexHome)
	usageMap, scannedRateLimits := codexResultUsageMap(startTime, taskCodexHome, threadID, resumed, model, usage, liveRateLimits)

	// Plan quota: the live token_count capture is fresher than anything
	// the JSONL scan can recover, so it wins; the scan covers runs whose
	// events never reached the notification stream. Only a usable live
	// snapshot wins: an empty one (null/{} round-trip) must let the scan
	// result through instead of masking it with "nothing".
	rateLimits := liveRateLimits
	if !codexRateLimitsUsable(rateLimits) {
		rateLimits = scannedRateLimits
	}
	planQuota := codexRateLimitsToPlanQuota(rateLimits, time.Now())
	return usageMap, planQuota
}
