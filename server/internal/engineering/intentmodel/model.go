package intentmodel

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
)

type trace struct {
	ID     string   `json:"trace_id"`
	Events []string `json:"events"`
}

type sampling struct {
	MaxSteps   int    `json:"max_steps"`
	MaxSamples int    `json:"max_samples"`
	Seed       uint64 `json:"seed"`
}

type control struct {
	Policy  string   `json:"policy"`
	TraceID string   `json:"trace_id"`
	Values  readings `json:"values"`
}

type operation struct {
	Kind  string `json:"kind"`
	Issue string `json:"issue"`
	Rule  string `json:"activation_rule"`
	Scope struct {
		Kind   string   `json:"kind"`
		Issues []string `json:"issue_ids"`
	} `json:"applies_to_scope"`
}

type scenario struct {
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
	Defs     map[string]operation `json:"event_defs"`
	Traces   []trace              `json:"traces"`
	Controls struct {
		Positive control `json:"positive"`
		Negative control `json:"negative"`
	} `json:"controls"`
	Quint *sampling `json:"quint"`
}

type limits struct {
	Wall   int64 `json:"wall_ms"`
	CPU    int64 `json:"cpu_ms"`
	Memory int64 `json:"memory_mib"`
}

type request struct {
	Schema   string              `json:"schema"`
	Contract Manifest            `json:"contract"`
	Markdown string              `json:"content_markdown"`
	Scenario json.RawMessage     `json:"scenario"`
	Limits   limits              `json:"limits"`
	Values   map[string]readings `json:"values"`
}

type step struct {
	Step     int    `json:"step"`
	Event    string `json:"event"`
	Expected int    `json:"expected"`
}

type difference struct {
	step
	Actual int `json:"actual"`
}

type evaluation struct {
	Policy         string      `json:"policy"`
	TraceID        string      `json:"trace_id"`
	Steps          []step      `json:"steps"`
	Accepted       *bool       `json:"accepted,omitempty"`
	Counterexample []string    `json:"counterexample,omitempty"`
	FirstDiff      *difference `json:"first_diff,omitempty"`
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
	ev.FirstDiff = &difference{step{n, prefix[n-1], 0}, 1}
}

type comparison struct {
	TraceID   string      `json:"trace_id"`
	Left      string      `json:"left_policy"`
	Right     string      `json:"right_policy"`
	FirstDiff *difference `json:"first_diff"`
}

type controlResults struct {
	Passed   bool        `json:"passed"`
	Positive bool        `json:"positive"`
	Negative bool        `json:"negative"`
	Mutant   *evaluation `json:"looseStep,omitempty"`
}

type result struct {
	Evaluations []evaluation   `json:"evaluations"`
	Comparisons []comparison   `json:"comparisons"`
	Controls    controlResults `json:"controls"`
	Tools       map[string]any `json:"tools"`
	Status      string         `json:"status,omitempty"`
	Reason      string         `json:"reason,omitempty"`
	Recovery    string         `json:"recovery_action,omitempty"`
}

// Evaluate returns evidence only. The scheduler owns the verdict and ledger.
func Evaluate(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
	r := result{Evaluations: []evaluation{}, Comparisons: []comparison{}, Tools: map[string]any{}}
	var req request
	if json.Unmarshal(raw, &req) != nil || req.Schema != schema {
		r.fail("invalid_request", "supply a complete intent.v1 request")
	} else if err := r.run(ctx, req); err != nil {
		r.fail(err.Error(), "check the frozen model, traces, tool installation and granted limits, then rerun")
	}
	r.Controls.Passed = r.Reason == "" && r.Controls.Positive && r.Controls.Negative
	return json.Marshal(r)
}

func (r *result) fail(reason, recovery string) {
	r.Status, r.Reason, r.Recovery = "unverified", reason, recovery
	r.Evaluations = r.Evaluations[:0]
	r.Comparisons = r.Comparisons[:0]
}

func (r *result) run(ctx context.Context, req request) error {
	s := extract(req.Markdown, 1)
	if len(s.Diagnostics) > 0 || s.SpecSHA == "" || s.SpecSHA != req.Contract.SpecSHA || s.EventSHA != req.Contract.EventSHA ||
		!slices.Equal(s.Policies, req.Contract.Policies) || (s.Policy == nil) != (req.Contract.Policy == nil) || s.Policy != nil && *s.Policy != *req.Contract.Policy ||
		canonical(s.scenario) != canonical(req.Scenario) {
		return errors.New("invalid_or_changed_model")
	}
	r.Tools["lines"] = s.lines
	r.Tools["spec_sha256"] = s.SpecSHA
	r.Tools["event_sha256"] = s.EventSHA
	sc := s.inputs
	if req.Values != nil {
		if len(req.Values) != len(sc.Traces) {
			return errors.New("incomplete_values")
		}
		for _, t := range sc.Traces {
			if len(req.Values[t.ID]) != len(t.Events) {
				return errors.New("incomplete_values")
			}
		}
	}
	if req.Limits.Wall <= 0 || req.Limits.CPU <= 0 || req.Limits.Memory <= 0 {
		return errors.New("missing_limits")
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(min(req.Limits.Wall, 60000))*time.Millisecond)
	defer cancel()
	runner, err := newRunner(ctx, req.Limits, r.Tools)
	if err != nil {
		return err
	}
	start := time.Now()
	defer func() {
		runner.close()
		runner.used.Wall = time.Since(start).Milliseconds()
		r.Tools["used"] = runner.used
	}()
	if err = r.evaluateVDM(runner, s, req.Values); err != nil {
		return err
	}
	if sc.Quint != nil {
		if err = r.sample(runner, s); err != nil {
			return err
		}
	}
	return ctx.Err()
}

// Activation's fixed typed adapter covers exactly the six schedules of three
// distinct operations. Trace IDs are references, never executable input.
func (sc scenario) valid(policies []string) bool {
	f := sc.Fixture
	start := f.Initial
	if f.Basis == "" || f.Target == "" || f.Basis == f.Target || len(f.Changes) != 2 || !slices.Contains(f.Changes, "A") || !slices.Contains(f.Changes, "B") ||
		start.Approved == nil || *start.Approved || start.Done == nil || len(start.Done) != 0 || start.Effective == nil || *start.Effective != 0 {
		return false
	}

	approval := sc.Defs["P"]
	if len(sc.Defs) != 3 || approval.Kind != "approve" || approval.Rule != "on_bound_issues_done" || approval.Scope.Kind != "bound_issues" || !slices.Equal(approval.Scope.Issues, []string{"A"}) {
		return false
	}
	for _, issue := range f.Changes {
		if op := sc.Defs[issue]; op.Kind != "done" || op.Issue != issue {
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
