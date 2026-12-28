package intentmodel

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
)

// Expectation keeps the v1 scalar on the wire. A set is unordered, and an
// explicit open point is different from a missing model output.
type Expectation []int

func (v Expectation) MarshalJSON() ([]byte, error) {
	switch len(v) {
	case 0:
		return []byte(`"undecided"`), nil
	case 1:
		return json.Marshal(v[0])
	default:
		return json.Marshal([]int(v))
	}
}

func (v *Expectation) UnmarshalJSON(raw []byte) error {
	if string(raw) == `"undecided"` {
		*v = Expectation{}
		return nil
	}
	if raw[0] != '[' {
		raw = append(append([]byte{'['}, raw...), ']')
	}
	var xs readings
	if json.Unmarshal(raw, &xs) != nil || len(xs) == 0 {
		return errors.New("invalid_expectation")
	}
	*v = Expectation(xs)
	return nil
}

type entry struct {
	Derive    string `json:"derive"`
	Accept    string `json:"accept"`
	Action    string `json:"action,omitempty"`
	Invariant string `json:"invariant,omitempty"`
}

type specification struct {
	schedule
	Fixture struct {
		Initial readings         `json:"initial"`
		Domain  readings         `json:"domain"`
		Entries map[string]entry `json:"entries"`
	} `json:"fixture"`
	Defs map[string]struct {
		Kind string   `json:"kind"`
		Args readings `json:"args"`
	} `json:"event_defs"`
}

// Only single names and serialized integer vectors cross the interpreter
// boundary. VDMJ resolves names and checks the actual calls in the module.
func symbol(s string) bool {
	if s == "" {
		return false
	}
	for i, c := range s {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || i > 0 && (c == '_' || c >= '0' && c <= '9')) {
			return false
		}
	}
	return true
}

func (sc specification) contains(values []int) bool {
	for _, v := range values {
		if !slices.Contains(sc.Fixture.Domain, v) {
			return false
		}
	}
	return true
}

func (sc specification) valid(policies []string) bool {
	f := sc.Fixture
	if f.Initial == nil || len(f.Domain) == 0 || len(f.Entries) != len(policies) || len(sc.Traces) == 0 {
		return false
	}
	if q := sc.Quint; q != nil && (q.MaxSteps < 1 || q.MaxSamples < 1 || q.Seed == 0) {
		return false
	}
	seen := map[string]bool{}
	for _, p := range policies {
		e := f.Entries[p]
		if strings.TrimSpace(p) == "" || seen[p] || !symbol(e.Derive) || !symbol(e.Accept) {
			return false
		}
		if sc.Quint != nil && (!symbol(e.Action) || !symbol(e.Invariant)) {
			return false
		}
		seen[p] = true
	}
	for id, op := range sc.Defs {
		if id == "" || !symbol(op.Kind) || op.Args == nil {
			return false
		}
	}
	sizes := map[string]int{}
	for _, t := range sc.Traces {
		if t.ID == "" || sizes[t.ID] != 0 || len(t.Events) == 0 {
			return false
		}
		sizes[t.ID] = len(t.Events)
		for _, id := range t.Events {
			if _, ok := sc.Defs[id]; !ok {
				return false
			}
		}
	}
	for _, c := range []control{sc.Controls.Positive, sc.Controls.Negative} {
		if !seen[c.Policy] || len(c.Values) == 0 || len(c.Values) != sizes[c.TraceID] || !sc.contains(c.Values) {
			return false
		}
	}
	return true
}

func vector(xs readings) string {
	data, _ := json.Marshal(xs)
	return string(data)
}

// Keep the entire -e argument below the per-argument exec limit, including
// repeated references to an operation with large arguments.
const batchLimit = 128000

func (sc specification) expression(policy string, t trace, observed readings) (string, error) {
	entry := sc.Fixture.Entries[policy]
	var ops strings.Builder
	for i, id := range t.Events {
		op := sc.Defs[id]
		if i > 0 {
			ops.WriteByte(',')
		}
		ops.WriteString("mk_(<" + op.Kind + ">," + vector(op.Args) + ")")
		if ops.Len() > batchLimit {
			return "", errors.New("model_batch_too_large")
		}
	}
	// Each check applies to an entire trace, including history-dependent
	// constraints not expressible by the per-step sets.
	predicate := func(xs string) string { return "if " + entry.Accept + "(initial,events," + xs + ") then 1 else 0" }
	checks := []string{"if forall vs in seq choices & card elems vs = 1 then (" + predicate("[hd vs | vs in seq choices]") + ") else 1"}
	for _, c := range []control{sc.Controls.Positive, sc.Controls.Negative} {
		if c.Policy == policy && c.TraceID == t.ID {
			checks = append(checks, predicate(vector(c.Values)))
		}
	}
	if observed != nil {
		checks = append(checks, predicate(vector(observed)))
	}
	return "(let initial = " + vector(sc.Fixture.Initial) + ", events = [" + ops.String() + "] in let choices = " + entry.Derive + "(initial,events) in choices ^ [[" + strings.Join(checks, ",") + "]])", nil
}

func (r *result) evaluateSpec(run *runner, s source, values map[string]readings) error {
	sc := s.spec
	var batch strings.Builder
	batch.WriteByte('[')
	for _, p := range s.Policies {
		for _, t := range sc.Traces {
			if !sc.contains(values[t.ID]) {
				return errors.New("invalid_reading")
			}
			if batch.Len() > 1 {
				batch.WriteByte(',')
			}
			expr, err := sc.expression(p, t, values[t.ID])
			if err != nil {
				return err
			}
			batch.WriteString(expr)
			if batch.Len() > batchLimit {
				return errors.New("model_batch_too_large")
			}
		}
	}
	batch.WriteByte(']')
	rows, err := run.batch(s, batch.String())
	if err != nil {
		return err
	}
	for i, p := range s.Policies {
		for j, t := range sc.Traces {
			ev := evaluation{Policy: p, TraceID: t.ID}
			if err := r.recordSpec(sc, &ev, t, rows[len(r.Evaluations)], values[t.ID]); err != nil {
				return err
			}
			if i > 0 {
				left := r.Evaluations[j]
				for n, step := range ev.Steps {
					if !slices.Equal(left.Steps[n].Expected, step.Expected) {
						r.Comparisons = append(r.Comparisons, comparison{t.ID, left.Policy, p, &difference{left.Steps[n], step.Expected}})
						break
					}
				}
			}
			r.Evaluations = append(r.Evaluations, ev)
		}
	}
	return nil
}

func (r *result) recordSpec(sc specification, ev *evaluation, t trace, row []readings, observed readings) error {
	invalid := errors.New("incomplete_vdmj_trace")
	if len(row) != len(t.Events)+1 {
		return invalid
	}
	for i, id := range t.Events {
		xs := row[i]
		if xs == nil || !sc.contains(xs) {
			return errors.New("invalid_vdmj_output")
		}
		slices.Sort(xs)
		allowed := Expectation(slices.Compact(xs))
		if len(allowed) == 0 {
			ev.Reason = "undecided"
			ev.Recovery = "resolve the open step in the specification and rerun"
		}
		ev.Steps = append(ev.Steps, step{i + 1, id, allowed})
	}
	checks := row[len(t.Events)]
	if len(checks) == 0 || checks[0] != 1 {
		return errors.New("inconsistent_predicate")
	}
	checks = checks[1:]
	for i, c := range []control{sc.Controls.Positive, sc.Controls.Negative} {
		if c.Policy != ev.Policy || c.TraceID != t.ID {
			continue
		}
		if len(checks) == 0 || ev.Reason != "" {
			return errors.New("inconclusive_control")
		}
		if i == 0 {
			if checks[0] != 1 || ev.firstMismatch(c.Values) != nil {
				return errors.New("positive_control_failed")
			}
			r.Controls.Positive = true
		} else {
			if checks[0] != 0 {
				return errors.New("negative_control_failed")
			}
			r.Controls.Negative = true
		}
		checks = checks[1:]
	}
	if observed != nil {
		if len(checks) != 1 || checks[0] != 0 && checks[0] != 1 {
			return invalid
		}
		if ev.Reason == "" {
			accepted := checks[0] == 1
			ev.Accepted = &accepted
			ev.FirstDiff = ev.firstMismatch(observed)
			if accepted && ev.FirstDiff != nil {
				return errors.New("inconsistent_predicate")
			}
		}
		checks = checks[1:]
	}
	if len(checks) != 0 {
		return invalid
	}
	return nil
}

func (ev evaluation) firstMismatch(xs readings) *difference {
	for i, v := range xs {
		if !slices.Contains(ev.Steps[i].Expected, v) {
			return &difference{ev.Steps[i], Expectation{v}}
		}
	}
	return nil
}
