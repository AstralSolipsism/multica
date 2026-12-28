package intentreplay

import "time"

type Resources struct {
	Wall   int64 `json:"wall_ms"`
	CPU    int64 `json:"cpu_ms"`
	Memory int64 `json:"memory_mib"`
	DB     int64 `json:"db_runs"`
}
type Decision struct {
	Actor  string    `json:"actor_id"`
	Action string    `json:"action"`
	Digest string    `json:"input_sha256"`
	Grant  Resources `json:"grant"`
	At     time.Time `json:"decided_at"`
}
type Budget struct {
	Scope     string               `json:"scope"`
	Requested Resources            `json:"requested"`
	Limits    map[string]Resources `json:"limits"`
	Reserved  Resources            `json:"reserved"`
	Used      Resources            `json:"used"`
	Exceeded  []string             `json:"exceeded"`
	Decision  *Decision            `json:"decision,omitempty"`
}

func (r Resources) Add(v Resources) Resources {
	return Resources{r.Wall + v.Wall, r.CPU + v.CPU, r.Memory + v.Memory, r.DB + v.DB}
}
func (r Resources) Valid() bool {
	return r.Wall >= 0 && r.CPU >= 0 && r.Memory >= 0 && r.DB >= 0 && max(r.Wall, r.CPU, r.Memory, r.DB) <= 1<<31
}
func (r Resources) Excess(limit Resources) []string {
	var out []string
	if r.Wall > limit.Wall {
		out = append(out, "wall_ms")
	}
	if r.CPU > limit.CPU {
		out = append(out, "cpu_ms")
	}
	if r.Memory > limit.Memory {
		out = append(out, "memory_mib")
	}
	if r.DB > limit.DB {
		out = append(out, "db_runs")
	}
	return out
}

// Keep consumption, but release peak memory when a concurrent run finishes.
func (b Budget) Charge() Resources {
	used := b.Used
	used.Memory = 0
	return used.Add(b.Reserved)
}

func (b *Budget) Reserve(session, task Resources, reuse bool) string {
	b.Limits = map[string]Resources{"task": {120000, 240000, 4096, 1}}
	if b.Scope == "turn" {
		b.Limits["session"] = Resources{480000, 960000, 8192, 4}
	}
	b.Exceeded = []string{}
	// A recovered delivery shares the original task allowance. Keep the
	// signed request intact and reserve only the remaining execution time.
	need := b.Requested
	if b.Scope == "project" {
		if b.Used.Wall < need.Wall {
			need.Wall -= b.Used.Wall
		}
		if b.Used.CPU < need.CPU {
			need.CPU -= b.Used.CPU
		}
		if reuse {
			need.DB = 0
		}
	}
	var grant Resources
	if b.Decision != nil {
		grant = b.Decision.Grant
	}
	for _, name := range []string{"task", "session"} {
		limit, ok := b.Limits[name]
		if !ok {
			continue
		}
		used := task
		if name == "session" {
			used = session
		}
		for _, dim := range used.Add(need).Excess(limit.Add(grant)) {
			b.Exceeded = append(b.Exceeded, name+"."+dim)
		}
	}
	if len(b.Exceeded) > 0 {
		return "pending_confirmation"
	}
	b.Reserved = need
	return "queued"
}
