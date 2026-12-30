package handler

import "encoding/json"

// RuntimeSystemStatsResponse is the API projection of one machine-level
// host metrics sample (protocol.HostMetrics on the daemon heartbeat wire)
// plus the server-computed staleness flag. Pointer percents distinguish a
// real 0% from "not sampled".
type RuntimeSystemStatsResponse struct {
	CPUPercent    *float64 `json:"cpu_percent"`
	MemoryPercent *float64 `json:"memory_percent"`
	// CapturedAt is unix seconds stamped by the daemon's sampler.
	CapturedAt int64 `json:"captured_at"`
	// Stale is computed at read time against the server clock: the sample is
	// older than the 30s freshness SLA and no longer describes current load.
	Stale bool `json:"stale"`
}

// Like Metadata, plan quota is validated on write and served as opaque JSON.
func runtimePlanQuota(raw []byte) any {
	var quota any
	if raw != nil {
		json.Unmarshal(raw, &quota)
	}
	return quota
}
