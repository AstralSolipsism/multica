package intentmodel

import (
	"errors"
	"fmt"
	"slices"
	"time"
)

type simulation struct {
	Status  string
	Seed    *uint64
	Modules []struct {
		Name         string
		Declarations []struct{ Name, Kind string }
	}
	ITF struct {
		Meta   struct{ Status string } `json:"#meta"`
		States []struct {
			LastEvent string
			Active    *bool
		}
	} `json:"-"`
}

func (s simulation) has(name string) bool {
	for _, m := range s.Modules {
		if m.Name == "activation" {
			for _, d := range m.Declarations {
				if d.Kind == "def" && d.Name == name {
					return true
				}
			}
		}
	}
	return false
}

// Only a rising edge needs authorization. Both policies exclude B. P can
// activate an already completed A only under the approval policy.
func eligible(policy, event string, prefix []string) bool {
	return event == "A" && slices.Contains(prefix, "P") || policy == "onApproval" && event == "P" && slices.Contains(prefix, "A")
}

func (sim simulation) evidence(policy string, sc scenario) (evaluation, error) {
	invalid := errors.New("incomplete_or_inconsistent_quint_trace")
	states := sim.ITF.States
	if sim.Seed == nil || len(states) < 2 || len(states) > 4 || states[0].Active == nil || *states[0].Active || states[0].LastEvent != "start" ||
		sim.Status == "ok" && len(states) != 4 {
		return evaluation{}, invalid
	}
	ids := map[string]string{"approveA": "P", "completeA": "A", "completeB": "B"}
	var prefix []string
	ev := evaluation{Policy: policy}
	for i, state := range states[1:] {
		id := ids[state.LastEvent]
		if state.Active == nil || id == "" || slices.Contains(prefix, id) {
			return ev, invalid
		}
		if !*states[i].Active && *state.Active && !eligible(policy, id, prefix) {
			ev.FirstDiff = &difference{step{i + 1, id, 0}, 1}
			ev.Counterexample = append(prefix, id)
			break
		}
		prefix = append(prefix, id)
	}
	if (sim.Status == "violation") != (ev.FirstDiff != nil) {
		return ev, invalid
	}
	for _, t := range sc.Traces {
		if ev.FirstDiff != nil && slices.Equal(t.Events[:len(ev.Counterexample)], ev.Counterexample) {
			ev.TraceID = t.ID
			break
		}
	}
	return ev, nil
}

func (r *result) sample(run *runner, s source) error {
	sc := s.inputs
	start := time.Now()
	defer func() { r.Tools["quint_ms"] = time.Since(start).Milliseconds() }()
	cli, err := run.quintCLI()
	if err != nil {
		return err
	}
	if err = run.write("activation.qnt", s.quint); err != nil {
		return err
	}
	r.Tools["quint_sha256"] = digest(s.quint)
	r.Tools["backend"] = "typescript"
	r.Tools["sampling"] = sc.Quint
	r.Tools["scope"] = "Bounded sampling only. Absence of a counterexample is not a proof."
	policy := s.Policies[0]
	if s.Policy != nil {
		policy = *s.Policy
	}
	check := func(action, p string) (simulation, error) {
		invariant := "eligibleTrigger"
		if p == "onApproval" {
			invariant = `eligibleTrigger or (lastEvent == "approveA" and approved and doneA)`
		}
		sim, err := run.simulate(cli, action, invariant, *sc.Quint)
		if err != nil {
			return sim, err
		}
		ev, err := sim.evidence(p, sc)
		if err != nil {
			return sim, err
		}
		r.Tools[action] = map[string]any{"policy": p, "status": sim.Status, "seed": fmt.Sprintf("0x%x", *sim.Seed)}
		if action == "looseStep" {
			ev.Policy = action
			if ev.FirstDiff == nil || ev.TraceID != sc.Controls.Negative.TraceID || ev.FirstDiff.Event != "B" {
				return sim, errors.New("quint_negative_control_failed")
			}
		}
		if ev.FirstDiff != nil {
			// The trace prefix comes from Quint. Only VDM supplies expected
			// versions. Keep the deliberate mutant separate from both policies.
			for i, derived := range r.Evaluations {
				if derived.Policy != p || derived.TraceID != ev.TraceID {
					continue
				}
				if action == "looseStep" {
					ev.Steps = derived.Steps[:len(ev.Counterexample)]
					r.Controls.Mutant = &ev
				} else {
					r.Evaluations[i].Counterexample = ev.Counterexample
					r.Evaluations[i].FirstDiff = ev.FirstDiff
				}
				break
			}
		}
		return sim, nil
	}
	sim, err := check("step", policy)
	if err != nil {
		return err
	}
	if sim.has("looseStep") {
		_, err = check("looseStep", policy)
	}
	return err
}
