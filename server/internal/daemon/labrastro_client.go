package daemon

import (
	"context"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// HeartbeatExtras carries the optional observational attachments of one
// heartbeat: the runtime's latest plan-quota snapshot and the daemon host's
// latest metrics sample. Nil fields are omitted from the wire body, and old
// servers ignore unknown keys, so a zero HeartbeatExtras reproduces the
// pre-feature request exactly.
type HeartbeatExtras struct {
	PlanQuota *protocol.RuntimePlanQuota
	Metrics   *protocol.HostMetrics
	// ThinkingAdapt is the daemon's Jev health snapshot, attached only for
	// runtimes whose provider supports thinking control (contract §8).
	ThinkingAdapt *protocol.ThinkingAdaptSnapshot
}

func (c *Client) SendHeartbeat(ctx context.Context, runtimeID string, extras HeartbeatExtras) (*HeartbeatResponse, error) {
	body := map[string]any{
		"runtime_id":             runtimeID,
		"supports_batch_import":  true,
		"supports_queued_update": true,
	}
	if extras.PlanQuota != nil {
		body["plan_quota"] = extras.PlanQuota
	}
	if extras.Metrics != nil {
		body["metrics"] = extras.Metrics
	}
	if extras.ThinkingAdapt != nil {
		body["thinking_adapt"] = extras.ThinkingAdapt
	}
	var resp HeartbeatResponse
	if err := c.postJSON(ctx, "/api/daemon/heartbeat", body, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}
