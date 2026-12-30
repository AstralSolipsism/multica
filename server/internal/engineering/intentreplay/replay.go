// Package intentreplay compares platform observations with frozen model output.
package intentreplay

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"

	"github.com/multica-ai/multica/server/internal/engineering/intentmodel"
)

type Trace struct {
	ID     string   `json:"trace_id"`
	Events []string `json:"events"`
}
type control struct {
	Policy string `json:"policy"`
	Trace  string `json:"trace_id"`
	Values []int  `json:"values"`
}
type controls struct {
	Positive control `json:"positive"`
	Negative control `json:"negative"`
}

type Scenario struct {
	Fixture  json.RawMessage            `json:"fixture"`
	Defs     map[string]json.RawMessage `json:"event_defs"`
	Traces   []Trace                    `json:"traces"`
	Controls json.RawMessage            `json:"controls"`
	Adapter  string                     `json:"adapter_id,omitempty"`
	Quint    json.RawMessage            `json:"quint,omitempty"`
}

// Manifest is the complete client-owned portion of a frozen input.
type Manifest struct {
	Schema   string   `json:"schema"`
	Policy   *string  `json:"policy"`
	Policies []string `json:"policies"`
	Scenario Scenario `json:"scenario"`
	Lanes    []string `json:"required_lanes"`
}

type Input struct {
	Manifest
	Markdown string `json:"content_markdown"`
	Spec     string `json:"spec_sha256"`
	Events   string `json:"event_sha256"`
	Invalid  bool   `json:"invalid,omitempty"`
}

func Digest(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }
func Hash(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return Digest(b)
}

type Patch struct {
	Repository string `json:"repository"`
	Commit     string `json:"commit_sha"`
	Issue      string `json:"issue_id"`
	Kind       string `json:"pull_request_kind,omitempty"`
	PR         string `json:"pull_request_id,omitempty"`
	Head       string `json:"head_sha,omitempty"`
	Base       string `json:"base_sha,omitempty"`
	Digest     string `json:"patch_sha256,omitempty"`
}

type Identity struct {
	Patch    Patch
	Contract string
	Epoch    int64
}

// Validity is derived at read and completion time. A run never changes
// another report or moves a shared "latest" pointer.
func (old Identity) Validity(current Identity) []string {
	out := []string{}
	if old.Patch != current.Patch {
		out = append(out, "stale_patch")
	}
	if old.Contract != current.Contract {
		out = append(out, "stale_contract")
	}
	if old.Epoch != current.Epoch {
		out = append(out, "wiki_agent_epoch_stale")
	}
	return out
}

type Observation struct {
	Trace   string `json:"trace_id"`
	Step    int    `json:"step"`
	Version string `json:"effective_version_id"`
}
type Versions struct {
	Basis  string `json:"basis"`
	Target string `json:"target"`
}
type Readings struct {
	Failure      string              `json:"-"`
	Versions     map[string]Versions `json:"versions"`
	Observations []Observation       `json:"observations"`
}
type Step struct {
	Step     int                     `json:"step"`
	Event    string                  `json:"event"`
	Expected intentmodel.Expectation `json:"expected"`
	State    json.RawMessage         `json:"state,omitempty"`
}
type Diff struct {
	Step     int                     `json:"step"`
	Event    string                  `json:"event"`
	Expected intentmodel.Expectation `json:"expected"`
	Actual   int                     `json:"actual"`
}
type Evaluation struct {
	Policy         string          `json:"policy"`
	Trace          string          `json:"trace_id"`
	Steps          []Step          `json:"steps"`
	Diff           *Diff           `json:"first_diff,omitempty"`
	Accepted       *bool           `json:"accepted,omitempty"`
	Counterexample json.RawMessage `json:"counterexample,omitempty"`
	Reason         string          `json:"reason,omitempty"`
	Recovery       string          `json:"recovery_action,omitempty"`
}
type Finding struct {
	Lane      string   `json:"lane"`
	Policy    string   `json:"policy"`
	Trace     string   `json:"trace_id"`
	Scope     []string `json:"scope"`
	Source    string   `json:"source"`
	Status    string   `json:"status"`
	Diff      *Diff    `json:"first_diff,omitempty"`
	Reason    string   `json:"reason,omitempty"`
	Recovery  string   `json:"recovery_action,omitempty"`
	Omissions []string `json:"omissions"`
}

func Unverified(lanes []string, reason string) []Finding {
	var out []Finding
	for _, lane := range lanes {
		source := "derived"
		if lane == "implementation" {
			source = "observed"
		}
		out = append(out, Finding{Lane: lane, Source: source, Scope: []string{}, Status: "unverified", Reason: reason, Recovery: "restore inputs and tools, then retry", Omissions: []string{"requested scope"}})
	}
	return out
}

func (r Readings) Values(traces []Trace) (map[string][]int, bool) {
	out := map[string][]int{}
	i := 0
	for _, t := range traces {
		v := r.Versions[t.ID]
		if t.ID == "" || len(t.Events) == 0 || v.Basis == "" || v.Target == "" || v.Target == v.Basis || out[t.ID] != nil {
			return nil, false
		}
		for j := range t.Events {
			if i >= len(r.Observations) {
				return nil, false
			}
			o := r.Observations[i]
			i++
			if o.Trace != t.ID || o.Step != j+1 {
				return nil, false
			}
			switch o.Version {
			case v.Basis:
				out[t.ID] = append(out[t.ID], 0)
			case v.Target:
				out[t.ID] = append(out[t.ID], 1)
			default:
				return nil, false
			}
		}
	}
	return out, len(out) > 0 && i == len(r.Observations) && len(out) == len(r.Versions)
}

func Compare(in Input, evals []Evaluation, r Readings, controls bool) []Finding {
	fail := func(reason string) []Finding { return Unverified(in.Lanes, reason) }
	if !controls || in.Invalid || len(in.Policies) == 0 || len(in.Scenario.Traces) == 0 {
		return fail("invalid_model_or_controls")
	}
	type key struct{ policy, trace string }
	index := map[key]Evaluation{}
	for _, e := range evals {
		k := key{e.Policy, e.Trace}
		if _, ok := index[k]; ok {
			return fail("incomplete_evaluation")
		}
		index[k] = e
	}
	var findings []Finding
	for _, policy := range in.Policies {
		for _, t := range in.Scenario.Traces {
			k := key{policy, t.ID}
			e, ok := index[k]
			if !ok || policy == "" || t.ID == "" || len(e.Steps) != len(t.Events) || len(e.Steps) == 0 {
				return fail("incomplete_evaluation")
			}
			delete(index, k)
			for j, s := range e.Steps {
				if s.Step != j+1 || s.Event != t.Events[j] || s.Expected == nil || in.Schema != intentmodel.V2 && (len(s.Expected) != 1 || s.Expected[0] != 0 && s.Expected[0] != 1) {
					return fail("invalid_step")
				}
			}
			f := Finding{Policy: policy, Trace: t.ID, Lane: "design", Source: "derived", Status: "in_scope_pass", Scope: t.Events, Omissions: []string{"other event sequences", "retries", "crashes"}}
			violation := len(e.Counterexample) > 0 && string(e.Counterexample) != "null" && string(e.Counterexample) != "false"

			if violation {
				if e.Diff == nil || e.Diff.Step < 1 || e.Diff.Step > len(t.Events) || e.Diff.Event != t.Events[e.Diff.Step-1] {
					return fail("invalid_counterexample")
				}
				f.Status = "counterexample"
				f.Diff = e.Diff
			}
			if e.Reason != "" || slices.ContainsFunc(e.Steps, func(s Step) bool { return len(s.Expected) == 0 }) {
				f.Status, f.Reason, f.Recovery = "unverified", "undecided", "resolve the open step in the specification and rerun"
			}
			if slices.Contains(in.Lanes, "design") {
				findings = append(findings, f)
			}
		}
	}
	if len(index) > 0 {
		return fail("unexpected_evaluation")
	}
	if !slices.Contains(in.Lanes, "implementation") {
		return findings
	}
	if !hasAdapter(in.Manifest) {
		missing := Unverified([]string{"implementation"}, "adapter_unavailable")
		missing[0].Recovery = "configure a compatible observation adapter and rerun"
		return append(findings, missing...)
	}
	if r.Failure != "" {
		return append(findings, Unverified([]string{"implementation"}, r.Failure)...)
	}
	values, ok := r.Values(in.Scenario.Traces)
	if !ok || in.Policy == nil || !slices.Contains(in.Policies, *in.Policy) {
		return append(findings, Unverified([]string{"implementation"}, "missing_observations_or_policy")...)
	}
	for _, e := range evals {
		if e.Policy != *in.Policy {
			continue
		}
		f := compareTrace(e, values[e.Trace], "observed")
		if f.Status != "unverified" && in.Schema == intentmodel.V2 && e.Accepted == nil {
			f.Status, f.Reason, f.Recovery = "unverified", "missing_trace_verdict", "resolve the contract and recheck the complete trace"
		} else if f.Status == "in_scope_pass" && e.Accepted != nil && !*e.Accepted {
			f.Status, f.Reason = "mismatch", "complete_trace_rejected"
		}
		findings = append(findings, f)
	}
	return findings
}

func compareTrace(e Evaluation, values []int, source string) Finding {
	f := Finding{Policy: e.Policy, Trace: e.Trace, Lane: "implementation", Source: source, Status: "in_scope_pass", Omissions: []string{"other event sequences", "retries", "crashes"}}
	for i, s := range e.Steps {
		f.Scope = append(f.Scope, s.Event)
		actual := values[i]
		if len(s.Expected) == 0 || e.Reason != "" {
			f.Status, f.Reason, f.Recovery = "unverified", "undecided", "resolve the open step in the specification and rerun"
			return f
		}
		if f.Diff == nil && !slices.Contains(s.Expected, actual) {
			f.Status = "mismatch"
			f.Diff = &Diff{s.Step, s.Event, s.Expected, actual}
		}
	}
	return f
}

// ActivationControl tests the comparator independently of product readings.
// It can veto a result, never grant a pass or supply a missing observation.
func ActivationControl(in Input, evals []Evaluation) (Finding, bool) {
	var refs controls
	if !strict(in.Scenario.Controls, &refs) {
		return Finding{}, false
	}
	inject := func(ref control, order string) Finding {
		for _, e := range evals {
			if e.Policy != ref.Policy || e.Trace != ref.Trace || len(e.Steps) != len(order) || !slices.Equal(ref.Values, []int{0, 0, 1}) {
				continue
			}
			for i, step := range e.Steps {
				if step.Expected == nil || step.Event != string(order[i]) {
					return Finding{}
				}
			}
			return compareTrace(e, ref.Values, "injected")
		}
		return Finding{}
	}
	positive := inject(refs.Positive, "PBA")
	negative := inject(refs.Negative, "APB")
	return negative, positive.Status == "in_scope_pass" && negative.Status == "mismatch"
}
