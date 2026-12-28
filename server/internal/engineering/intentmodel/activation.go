package intentmodel

import (
	"slices"
	"strings"
)

type operation struct {
	ID    string `json:"id,omitempty"`
	Kind  string `json:"kind"`
	Issue string `json:"issue"`
	Rule  string `json:"activation_rule"`
	Scope struct {
		Kind   string   `json:"kind"`
		Issues []string `json:"issue_ids"`
	} `json:"applies_to_scope"`
}

type activation struct {
	Fixture struct {
		Basis   string   `json:"basis"`
		Target  string   `json:"target"`
		Changes []string `json:"changes"`
		Initial struct {
			Approved  *bool    `json:"approved"`
			Done      []string `json:"done"`
			Effective *int     `json:"effective"`
		} `json:"initial"`
	} `json:"fixture"`
	Defs map[string]operation `json:"event_defs"`
	schedule
}

// Both tools check rising edges against the same policy. Only onApproval
// permits P to activate an already completed A. B is never a trigger.
func (ev *evaluation) checkTrigger(prefix []string, before, after bool) {
	if before || !after {
		return
	}
	event, prior := prefix[len(prefix)-1], prefix[:len(prefix)-1]
	if event == "A" && slices.Contains(prior, "P") ||
		ev.Policy == "onApproval" && event == "P" && slices.Contains(prior, "A") {
		return
	}
	ev.recordViolation(prefix)
}

func (ev *evaluation) recordViolation(prefix []string) {
	n := len(prefix)
	if len(ev.Counterexample) != 0 && len(ev.Counterexample) <= n {
		return
	}
	ev.Counterexample = prefix
	ev.FirstDiff = &difference{step{n, prefix[n-1], Expectation{0}}, Expectation{1}}
}

// Activation's fixed typed adapter covers exactly the six schedules of three
// distinct operations. Trace IDs are references, never executable input.
func (sc activation) valid(policies []string) bool {
	f := sc.Fixture
	start := f.Initial
	if f.Basis == "" || f.Target == "" || f.Basis == f.Target || len(f.Changes) != 2 || !slices.Contains(f.Changes, "A") || !slices.Contains(f.Changes, "B") ||
		start.Approved == nil || *start.Approved || start.Done == nil || len(start.Done) != 0 || start.Effective == nil || *start.Effective != 0 {
		return false
	}

	approval := sc.Defs["P"]
	if len(sc.Defs) != 3 || approval.ID != "" && approval.ID != "P" || approval.Kind != "approve" || approval.Rule != "on_bound_issues_done" || approval.Scope.Kind != "bound_issues" || !slices.Equal(approval.Scope.Issues, []string{"A"}) {
		return false
	}
	for _, issue := range f.Changes {
		if op := sc.Defs[issue]; op.ID != "" && op.ID != issue || op.Kind != "done" || op.Issue != issue {
			return false
		}
	}
	if len(sc.Traces) != 6 {
		return false
	}
	if q := sc.Quint; q != nil && (q.MaxSteps != 3 || q.MaxSamples < 1 || q.Seed == 0) {
		return false
	}
	seen := map[string]bool{}
	for _, p := range policies {
		if seen[p] || p != "replay" && p != "onApproval" {
			return false
		}
		seen[p] = true
	}
	orders := map[string]string{}
	ids := map[string]bool{}
	for _, t := range sc.Traces {
		order := strings.Join(t.Events, "")
		if t.ID == "" || ids[t.ID] || orders[order] != "" || len(t.Events) != 3 {
			return false
		}
		for id := range sc.Defs {
			if !slices.Contains(t.Events, id) {
				return false
			}
		}
		ids[t.ID] = true
		orders[order] = t.ID
	}
	check := func(c control, order string) bool {
		return seen[c.Policy] && c.TraceID == orders[order] && slices.Equal(c.Values, readings{0, 0, 1})
	}
	return check(sc.Controls.Positive, "PBA") && check(sc.Controls.Negative, "APB")
}
