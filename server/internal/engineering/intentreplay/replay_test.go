package intentreplay

import (
	"encoding/json"
	"slices"
	"testing"
)

func TestRejectLateObservation(t *testing.T) {
	old := Identity{Patch: Patch{Head: "same", Base: "before"}, Epoch: 3, Contract: "first"}
	current := old
	current.Patch.Base = "after"
	if !slices.Equal(old.Validity(current), []string{"stale_patch"}) {
		t.Fatal("late base appeared current")
	}
	current.Epoch++
	current.Contract = "second"
	if !slices.Equal(old.Validity(current), []string{"stale_patch", "stale_contract", "wiki_agent_epoch_stale"}) || len(current.Validity(current)) != 0 {
		t.Fatal("late report replaced current evidence")
	}
}

func TestActivationControlRejectsBrokenExamples(t *testing.T) {
	policy := "replay"
	in := Input{Manifest: Manifest{Policy: &policy, Lanes: []string{"implementation"}}}
	in.Scenario.Controls = []byte(`{"positive":{"policy":"replay","trace_id":"yes","values":[0,0,1]},"negative":{"policy":"replay","trace_id":"no","values":[0,0,1]}}`)
	for _, tc := range []struct {
		name     string
		pba, apb int
	}{
		{"looseStep accepts APB 001", 1, 1},
		{"PBA 001 unreachable", 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			zero := []int{0}
			evals := []Evaluation{
				{Policy: policy, Trace: "yes", Steps: []Step{{Event: "P", Expected: zero}, {Event: "B", Expected: zero}, {Event: "A", Expected: []int{tc.pba}}}},
				{Policy: policy, Trace: "no", Steps: []Step{{Event: "A", Expected: zero}, {Event: "P", Expected: zero}, {Event: "B", Expected: []int{tc.apb}}}},
			}
			if _, ok := ActivationControl(in, evals); ok {
				t.Fatal("one working control masked the other failure")
			}
		})
	}
}

func TestSpecObservation(t *testing.T) {
	policy := "wait"
	in := Input{Manifest: Manifest{Schema: "intent.v2", Policies: []string{policy}, Policy: &policy, Lanes: []string{"design", "implementation"}}}
	in.Scenario = Scenario{
		Adapter: "br4", Fixture: []byte(`{"initial":[0,0,0,0]}`),
		Defs:   map[string]json.RawMessage{"approve": []byte(`{"kind":"ApproveA","args":[]}`), "finish": []byte(`{"kind":"DoneA","args":[]}`)},
		Traces: []Trace{{"pair", []string{"approve", "finish"}}},
	}
	key := Collection(Patch{}, in.Manifest, "test")
	if key == "" {
		t.Fatal("missing projection")
	}
	in.Policy = new("alternative")
	if key != Collection(Patch{}, in.Manifest, "test") {
		t.Fatal("policy entered collection")
	}
	in.Policy = &policy
	readings := Readings{Versions: map[string]Versions{"pair": {"old", "new"}}, Observations: []Observation{{"pair", 1, "old"}, {"pair", 2, "new"}}}
	ev := Evaluation{Policy: policy, Trace: "pair", Steps: []Step{{Step: 1, Event: "approve", Expected: []int{0, 1}}, {Step: 2, Event: "finish", Expected: []int{0, 1}}}}
	check := func(design, implementation string) {
		t.Helper()
		got := Compare(in, []Evaluation{ev}, readings, true)
		if len(got) != 2 || got[0].Status != design || got[1].Status != implementation {
			t.Fatal(got)
		}
	}
	check("in_scope_pass", "unverified")
	ev.Accepted = new(false)
	check("in_scope_pass", "mismatch")
	ev.Accepted = new(true)
	check("in_scope_pass", "in_scope_pass")
	ev.Steps[1].Expected = []int{}
	check("unverified", "unverified")
	in.Scenario.Adapter = ""
	if Collection(Patch{}, in.Manifest, "test") != "" {
		t.Fatal("unknown adapter fell back to activation")
	}
}
