package intentmodel

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"time"
)

type activationState struct {
	LastEvent string
	Active    *bool
}

type specState struct {
	LastEvent string
	Value     struct {
		Integer string `json:"#bigint"`
	}
}

type simulation[T any] struct {
	Status  string
	Seed    *uint64
	Modules []struct {
		Name         string
		Declarations []struct{ Name, Kind string }
	}
	ITF struct {
		Meta   struct{ Status string } `json:"#meta"`
		States []T
	} `json:"-"`
}

func (s simulation[T]) has(name string) bool {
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

func activationEvidence(sim simulation[activationState], policy string, sc activation) (evaluation, error) {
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
		prefix = append(prefix, id)
		ev.checkTrigger(prefix, *states[i].Active, *state.Active)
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
	start := time.Now()
	defer func() { r.Tools["quint_ms"] = time.Since(start).Milliseconds() }()
	cli, err := run.quintCLI()
	if err != nil {
		return err
	}
	file := "activation.qnt"
	if s.Schema == V2 {
		file = "intent.qnt"
	}
	if err = run.write(file, s.quint); err != nil {
		return err
	}
	r.Tools["quint_sha256"] = digest(s.quint)
	r.Tools["backend"] = "typescript"
	r.Tools["sampling"] = s.Quint
	r.Tools["scope"] = "Bounded sampling only. Absence of a counterexample is not a proof."
	if s.Schema == V2 {
		return r.sampleSpec(run, s, cli)
	}
	sc := s.legacy
	policy := s.Policies[0]
	if s.Policy != nil {
		policy = *s.Policy
	}
	check := func(action, p string) (simulation[activationState], error) {
		invariant := "eligibleTrigger"
		if p == "onApproval" {
			invariant = `eligibleTrigger or (lastEvent == "approveA" and approved and doneA)`
		}
		sim, err := simulate[activationState](run, cli, "activation.qnt", action, invariant, *sc.Quint)
		if err != nil {
			return sim, err
		}
		ev, err := activationEvidence(sim, p, sc)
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
					r.Evaluations[i].recordViolation(ev.Counterexample)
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

// Each policy names an action and an invariant in the same Wiki module.
// An ITF counterexample must map to a declared trace before it can be cited.
func (r *result) sampleSpec(run *runner, s source, cli string) error {
	samples := map[string]any{}
	r.Tools["samples"] = samples
	for policyIndex, p := range s.Policies {
		entry := s.spec.Fixture.Entries[p]
		sim, err := simulate[specState](run, cli, "intent.qnt", entry.Action, entry.Invariant, *s.Quint)
		if err != nil {
			return err
		}
		states := sim.ITF.States
		invalid := errors.New("incomplete_or_inconsistent_quint_trace")
		if sim.Seed == nil || len(states) < 2 || len(states)-1 > s.Quint.MaxSteps {
			return invalid
		}
		samples[p] = map[string]any{"status": sim.Status, "seed": fmt.Sprintf("0x%x", *sim.Seed)}
		var prefix []string
		for _, state := range states[1:] {
			if _, ok := s.spec.Defs[state.LastEvent]; !ok {
				return invalid
			}
			prefix = append(prefix, state.LastEvent)
		}
		if sim.Status == "ok" {
			continue
		}
		last, err := strconv.Atoi(states[len(prefix)].Value.Integer)
		if err != nil {
			return invalid
		}
		matched := false
		for i, t := range s.Traces {
			if len(t.Events) < len(prefix) || !slices.Equal(t.Events[:len(prefix)], prefix) {
				continue
			}
			ev := &r.Evaluations[len(s.Traces)*policyIndex+i]
			ev.Counterexample = prefix
			ev.FirstDiff = &difference{ev.Steps[len(prefix)-1], Expectation{last}}
			matched = true
		}
		if !matched {
			return invalid
		}
	}
	return run.ctx.Err()
}
