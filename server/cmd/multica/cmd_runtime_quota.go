package main

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/multica-ai/multica/server/internal/cli"
)

var runtimeQuotaCmd = &cobra.Command{
	Use:   "quota [runtime-id]",
	Short: "Show the newest quota snapshot of each runtime, or of one runtime",
	Long: "Show each runtime's newest quota snapshot: the rate limits the provider CLI reported, " +
		"or the plan quota its machine's daemon collected when that was observed later.\n\n" +
		"Without an argument every runtime of `runtime list` is shown. " +
		"`runtime list` returns only the daemon-collected plan quota, which stays behind once a " +
		"provider reports rate limits; this command reads both and keeps the newer one. " +
		"A runtime that reported neither has a null quota. Table times are UTC.",
	Args: cobra.MaximumNArgs(1),
	RunE: runRuntimeQuota,
}

func init() {
	runtimeCmd.AddCommand(runtimeQuotaCmd)
	runtimeQuotaCmd.Flags().String("output", "table", "Output format: table or json")
}

// Runtime quota. A runtime's quota reaches the server on two channels: the
// daemon forwards the rate limits the provider CLI reports (rate_limits), and
// it polls a plan quota itself and sends it by heartbeat (plan_quota, the
// only one `runtime list` returns). The Runtimes page shows whichever was
// observed last, so this command reads both and keeps the same winner.

func runRuntimeQuota(cmd *cobra.Command, args []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}

	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	// plan_quota rides on the runtime list, which has no single-runtime read.
	var runtimes []map[string]any
	if err := client.GetJSON(ctx, "/api/runtimes", &runtimes); err != nil {
		return fmt.Errorf("list runtimes: %w", err)
	}

	var rateLimits map[string]map[string]any
	if len(args) == 1 {
		var one struct {
			RateLimits map[string]any `json:"rate_limits"`
		}
		if err := client.GetJSON(ctx, "/api/runtimes/"+args[0]+"/rate-limits", &one); err != nil {
			return fmt.Errorf("get runtime rate limits: %w", err)
		}
		rateLimits = map[string]map[string]any{args[0]: one.RateLimits}
	} else {
		var all struct {
			RateLimits map[string]map[string]any `json:"rate_limits"`
		}
		if err := client.GetJSON(ctx, "/api/runtimes/rate-limits", &all); err != nil {
			return fmt.Errorf("list runtime rate limits: %w", err)
		}
		rateLimits = all.RateLimits
	}

	entries := make([]runtimeQuotaEntry, 0, len(runtimes))
	for _, rt := range runtimes {
		if id := strVal(rt, "id"); len(args) == 0 || id == args[0] {
			entries = append(entries, newRuntimeQuotaEntry(rt, rateLimits[id]))
		}
	}

	output, _ := cmd.Flags().GetString("output")
	if output == "json" {
		return cli.PrintJSON(os.Stdout, entries)
	}
	printRuntimeQuotaTable(entries)
	return nil
}

// runtimeQuotaEntry is one runtime's newest quota snapshot. Quota is the
// server's snapshot as returned, so its shape follows Source: a rate_limits
// snapshot or a plan_quota snapshot. A runtime that reported neither has no
// source, no observed_at and a null quota.
type runtimeQuotaEntry struct {
	RuntimeID string `json:"runtime_id"`
	Name      string `json:"name"`
	Provider  string `json:"provider"`
	Source    string `json:"source,omitempty"`
	// ObservedAt is unix seconds, the unit both channels are compared in.
	ObservedAt int64          `json:"observed_at,omitempty"`
	Quota      map[string]any `json:"quota"`
}

// newRuntimeQuotaEntry keeps the snapshot the Runtimes page shows: rate_limits
// unless plan_quota was observed strictly later. A tie keeps rate_limits, and
// rate_limits without a window yields to plan_quota. A plan_quota with neither
// windows nor account pools is nothing to show.
func newRuntimeQuotaEntry(rt, rateLimits map[string]any) runtimeQuotaEntry {
	plan, _ := rt["plan_quota"].(map[string]any)
	planAt, rateAt := quotaTime(plan, "observed_at"), quotaTime(rateLimits, "observed_at")
	planUsable := !planAt.IsZero() && len(jsonObjects(plan, "windows"))+len(jsonObjects(plan, "account_pools")) > 0
	rateUsable := !rateAt.IsZero() && len(jsonObjects(rateLimits, "windows")) > 0

	entry := runtimeQuotaEntry{
		RuntimeID: strVal(rt, "id"),
		Name:      strVal(rt, "name"),
		Provider:  strVal(rt, "provider"),
	}
	switch {
	case planUsable && (!rateUsable || planAt.After(rateAt)):
		entry.Source, entry.ObservedAt, entry.Quota = "plan_quota", planAt.Unix(), plan
	case rateUsable:
		entry.Source, entry.ObservedAt, entry.Quota = "rate_limits", rateAt.Unix(), rateLimits
	}
	return entry
}

// quotaTime reads a timestamp in either channel's form: rate_limits writes
// RFC3339 strings, plan_quota unix seconds. The zero time when it is absent or
// unreadable.
func quotaTime(m map[string]any, key string) time.Time {
	switch v := m[key].(type) {
	case string:
		at, _ := time.Parse(time.RFC3339, v)
		return at
	case float64:
		return time.Unix(int64(v), 0)
	}
	return time.Time{}
}

// jsonObjects returns the objects of a JSON array field; entries that are not
// objects are left out.
func jsonObjects(m map[string]any, key string) []map[string]any {
	items, _ := m[key].([]any)
	objects := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if object, ok := item.(map[string]any); ok {
			objects = append(objects, object)
		}
	}
	return objects
}

// quotaWindow is one window of a quota snapshot, ready for the table.
type quotaWindow struct{ status, name, used, resetsAt string }

// windows lists the snapshot's windows. STATUS is the window's own verdict
// when the provider gives one, else its account's, else the snapshot's.
func (e runtimeQuotaEntry) windows() []quotaWindow {
	snapshotStatus := strVal(e.Quota, "status")
	var windows []quotaWindow
	add := func(w map[string]any, name, status string) {
		if status == "" {
			status = snapshotStatus
		}
		var used, resetsAt string
		if v, ok := w["used_percent"].(float64); ok {
			used = strconv.FormatFloat(v, 'f', -1, 64)
		}
		if at := quotaTime(w, "resets_at"); !at.IsZero() {
			resetsAt = at.UTC().Format(time.RFC3339)
		}
		windows = append(windows, quotaWindow{status, name, used, resetsAt})
	}
	switch e.Source {
	case "rate_limits":
		for _, w := range jsonObjects(e.Quota, "windows") {
			name := strings.TrimSpace(strVal(w, "label"))
			if name == "" {
				name = strVal(w, "kind")
			}
			add(w, name, strVal(w, "status"))
		}
	case "plan_quota":
		for _, w := range jsonObjects(e.Quota, "windows") {
			add(w, quotaWindowName(w, ""), "")
		}
		for _, pool := range jsonObjects(e.Quota, "account_pools") {
			prefix := strVal(pool, "id") + "/"
			for _, account := range jsonObjects(pool, "accounts") {
				for _, w := range jsonObjects(account, "windows") {
					add(w, quotaWindowName(w, prefix+strVal(account, "label")), strVal(account, "status"))
				}
			}
		}
	}
	return windows
}

// quotaWindowName names a plan-quota window: its pool and account, then its
// group, then its own name.
func quotaWindowName(w map[string]any, prefix string) string {
	return strings.Join(strings.Fields(prefix+" "+strVal(w, "group")+" "+strVal(w, "name")), " ")
}

func printRuntimeQuotaTable(entries []runtimeQuotaEntry) {
	headers := []string{"RUNTIME", "PROVIDER", "SOURCE", "STATUS", "WINDOW", "USED%", "RESETS AT", "OBSERVED AT"}
	var rows [][]string
	for _, entry := range entries {
		observedAt := time.Unix(entry.ObservedAt, 0).UTC().Format(time.RFC3339)
		for _, w := range entry.windows() {
			rows = append(rows, []string{entry.RuntimeID, entry.Provider, entry.Source, w.status, w.name, w.used, w.resetsAt, observedAt})
		}
	}
	cli.PrintTable(os.Stdout, headers, rows)
}
