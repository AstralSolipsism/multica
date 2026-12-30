package intentreplay

import "slices"

type Resources struct {
	Wall   int64 `json:"wall_ms"`
	CPU    int64 `json:"cpu_ms"`
	Memory int64 `json:"memory_mib"`
	DB     int64 `json:"db_runs"`
}

func (r Resources) Valid() bool {
	return r.Wall >= 0 && r.CPU >= 0 && r.Memory >= 0 && r.DB >= 0 && max(r.Wall, r.CPU, r.Memory, r.DB) <= 1<<31
}

// ExecutionLimits protects one invocation of the sandbox and model tools.
// These are also the fixed values used in historical delivery request keys.
func ExecutionLimits(lanes []string) Resources {
	if slices.Contains(lanes, "implementation") {
		return Resources{Wall: 120000, CPU: 240000, Memory: 4096, DB: 1}
	}
	return Resources{Wall: 30000, CPU: 60000, Memory: 1024}
}
