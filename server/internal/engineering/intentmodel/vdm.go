package intentmodel

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
)

// A missing value (including JSON null) must never decode as the old version.
type readings []int

func (v *readings) UnmarshalJSON(data []byte) error {
	var xs []*int
	if err := json.Unmarshal(data, &xs); err != nil {
		return err
	}
	if xs == nil {
		return errors.New("invalid_reading")
	}
	*v = make(readings, 0, len(xs))
	for _, x := range xs {
		if x == nil {
			return errors.New("invalid_reading")
		}
		*v = append(*v, *x)
	}
	return nil
}

func (v readings) vdm() string {
	xs := make([]string, len(v))
	for i, n := range v {
		xs[i] = [2]string{"<Old>", "<New>"}[n]
	}
	return "[" + strings.Join(xs, ",") + "]"
}

func (t trace) vdm() string {
	names := map[string]string{"A": "<DoneA>", "B": "<DoneB>", "P": "<ApproveA>"}
	return "[" + names[t.Events[0]] + "," + names[t.Events[1]] + "," + names[t.Events[2]] + "]"
}

// iota requires exactly one allowed successor. Ambiguous or impossible steps
// fail evaluation. The complete sequence is then checked by replay itself.
const deriveReplay = `
let a = iota v in set {<Old>,<New>} & accepts(<Old>,false,es(1),v) in
let b = iota v in set {<Old>,<New>} & accepts(a,es(1)=<ApproveA>,es(2),v) in
let c = iota v in set {<Old>,<New>} & accepts(b,<ApproveA> in set elems es(1,...,2),es(3),v) in
let xs = [a,b,c] in `

// Tie each probe to its trace before running the batch. Only fixed VDM
// tokens reach the interpreter. The predicate always sees a complete sequence.
type probe struct {
	trace
	policy   string
	observed readings
	control  *control
}

func (p probe) expression() string {
	derive := "let xs = onApproval(es) in "
	if p.policy == "replay" {
		derive = deriveReplay
	}
	predicate := func(v string) string {
		if p.policy == "replay" {
			return "replay(es," + v + ")"
		}
		return "xs = " + v
	}
	checks := []string{}
	if p.policy == "replay" {
		checks = append(checks, predicate("xs"))
	}
	if p.observed != nil {
		checks = append(checks, predicate(p.observed.vdm()))
	}
	if p.control != nil {
		checks = append(checks, predicate(p.control.Values.vdm()))
	}
	for i, c := range checks {
		checks[i] = "if " + c + " then 1 else 0"
	}
	return "(let es = " + p.vdm() + " in " + derive +
		"[[if v=<Old> then 0 elseif v=<New> then 1 else 2 | v in seq xs],[" + strings.Join(checks, ",") + "]])"
}

func (r *result) evaluateActivation(run *runner, s source, values map[string]readings) error {
	sc := s.legacy
	var probes []probe
	var expressions []string
	for _, policy := range s.Policies {
		for _, t := range sc.Traces {
			for _, v := range values[t.ID] {
				if v != 0 && v != 1 {
					return errors.New("invalid_version")
				}
			}
			p := probe{trace: t, policy: policy, observed: values[t.ID]}
			for _, c := range []*control{&sc.Controls.Positive, &sc.Controls.Negative} {
				if c.Policy == policy && c.TraceID == t.ID {
					p.control = c
				}
			}
			probes = append(probes, p)
			expressions = append(expressions, p.expression())
		}
	}
	rows, err := run.batch(s, "["+strings.Join(expressions, ",")+"]")
	if err != nil {
		return err
	}
	left := map[string]readings{}
	for i, p := range probes {
		for _, column := range rows[i] {
			for _, v := range column {
				if v != 0 && v != 1 {
					return errors.New("invalid_vdmj_output")
				}
			}
		}
		if err = r.record(p, rows[i], sc.Controls.Positive.TraceID); err != nil {
			return err
		}
		xs := rows[i][0]
		if p.policy == s.Policies[0] {
			left[p.ID] = xs
		} else if d := firstDiff(p.trace, left[p.ID], xs); d != nil {
			r.Comparisons = append(r.Comparisons, comparison{p.ID, s.Policies[0], p.policy, d})
		}
	}
	return nil
}

func firstDiff(t trace, want, got readings) *difference {
	for i, v := range want {
		if got[i] != v {
			return &difference{step{i + 1, t.Events[i], Expectation{v}}, Expectation{got[i]}}
		}
	}
	return nil
}

func (r *result) record(p probe, row []readings, positiveID string) error {
	incomplete := errors.New("incomplete_vdmj_trace")
	if len(row) != 2 || len(row[0]) != len(p.Events) {
		return incomplete
	}
	xs, checks := row[0], row[1]
	if p.policy == "replay" {
		if len(checks) == 0 || checks[0] != 1 {
			return errors.New("replay_rejected_derivation")
		}
		checks = checks[1:]
	}
	ev := evaluation{Policy: p.policy, TraceID: p.ID}
	for i, event := range p.Events {
		ev.Steps = append(ev.Steps, step{i + 1, event, Expectation{xs[i]}})
		ev.checkTrigger(p.Events[:i+1], i > 0 && xs[i-1] == 1, xs[i] == 1)
	}
	if p.observed != nil {
		if len(checks) == 0 {
			return incomplete
		}
		accepted := checks[0] == 1
		checks = checks[1:]
		ev.Accepted = &accepted
		diff := firstDiff(p.trace, xs, p.observed)
		if accepted != (diff == nil) {
			return errors.New("inconsistent_predicate")
		}
		if ev.FirstDiff == nil {
			ev.FirstDiff = diff
		}
	}
	if c := p.control; c != nil {
		if len(checks) == 0 {
			return incomplete
		}
		positive := p.ID == positiveID
		passed := (checks[0] == 1) == positive && slices.Equal(xs, c.Values) == positive
		if positive {
			if !passed {
				return errors.New("positive_control_failed")
			}
			r.Controls.Positive = true
		} else {
			if !passed {
				return errors.New("negative_control_failed")
			}
			r.Controls.Negative = true
		}
		checks = checks[1:]
	}
	if len(checks) != 0 {
		return incomplete
	}
	r.Evaluations = append(r.Evaluations, ev)
	return nil
}

func (run *runner) batch(s source, expression string) ([][]readings, error) {
	start := time.Now()
	out, err := run.vdm(s.vdm, expression)
	run.tools["vdmj_ms"] = time.Since(start).Milliseconds()
	if err != nil {
		return nil, err
	}
	var rows [][]readings
	if json.Unmarshal(out, &rows) != nil {
		return nil, errors.New("invalid_vdmj_output")
	}
	if len(rows) != len(s.Policies)*len(s.Traces) {
		return nil, errors.New("incomplete_vdmj_trace")
	}
	return rows, nil
}
