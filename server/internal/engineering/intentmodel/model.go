package intentmodel

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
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

type schedule struct {
	Adapter  string  `json:"adapter_id,omitempty"`
	Traces   []trace `json:"traces"`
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
	Step     int         `json:"step"`
	Event    string      `json:"event"`
	Expected Expectation `json:"expected"`
}

type difference struct {
	step
	Actual Expectation `json:"actual"`
}

type evaluation struct {
	Policy         string      `json:"policy"`
	TraceID        string      `json:"trace_id"`
	Steps          []step      `json:"steps"`
	Reason         string      `json:"reason,omitempty"`
	Recovery       string      `json:"recovery_action,omitempty"`
	Accepted       *bool       `json:"accepted,omitempty"`
	Counterexample []string    `json:"counterexample,omitempty"`
	FirstDiff      *difference `json:"first_diff,omitempty"`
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
	if json.Unmarshal(raw, &req) != nil || !Supported(req.Schema) {
		r.fail("invalid_request", "supply a supported intent request")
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
	if req.Schema != s.Schema || req.Contract.Schema != "" && req.Contract.Schema != s.Schema || len(s.Diagnostics) > 0 || s.SpecSHA == "" || s.SpecSHA != req.Contract.SpecSHA || s.EventSHA != req.Contract.EventSHA ||
		!slices.Equal(s.Policies, req.Contract.Policies) || (s.Policy == nil) != (req.Contract.Policy == nil) || s.Policy != nil && *s.Policy != *req.Contract.Policy ||
		canonical(s.scenario) != canonical(req.Scenario) {
		return errors.New("invalid_or_changed_model")
	}
	r.Tools["lines"] = s.lines
	r.Tools["spec_sha256"] = s.SpecSHA
	r.Tools["event_sha256"] = s.EventSHA
	sc := s.schedule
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
	if s.Schema == V2 {
		err = r.evaluateSpec(runner, s, req.Values)
	} else {
		err = r.evaluateActivation(runner, s, req.Values)
	}
	if err != nil {
		return err
	}
	if sc.Quint != nil {
		if err = r.sample(runner, s); err != nil {
			return err
		}
	}
	return ctx.Err()
}
