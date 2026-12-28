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

func TestBudgetReservation(t *testing.T) {
	b := Budget{Scope: "turn", Requested: Resources{Wall: 10, CPU: 15, Memory: 512, DB: 1}}
	if b.Reserve(Resources{}, Resources{}, false) != "queued" {
		t.Fatal(b)
	}
	concurrent := b.Charge()
	next := Budget{Scope: "turn", Requested: b.Requested}
	if next.Reserve(concurrent, concurrent, false) != "pending_confirmation" || !slices.Equal(next.Exceeded, []string{"task.db_runs"}) || next.Reserved != (Resources{}) {
		t.Fatal(next)
	}
	b.Used = Resources{Wall: 8, CPU: 4, Memory: 128, DB: 1}
	b.Reserved = Resources{}
	if b.Charge() != (Resources{Wall: 8, CPU: 4, DB: 1}) {
		t.Fatal(b)
	}
	if next.Reserve(Resources{DB: 4}, Resources{}, false) != "pending_confirmation" || !slices.Equal(next.Exceeded, []string{"session.db_runs"}) {
		t.Fatal(next)
	}
	next.Decision = &Decision{Grant: Resources{DB: 1}}
	if next.Reserve(Resources{DB: 4}, Resources{}, false) != "queued" {
		t.Fatal(next)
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

func TestDeliveryRecoveryReservation(t *testing.T) {
	request := Resources{Wall: 120000, CPU: 240000, Memory: 4096, DB: 1}
	b := Budget{Scope: "project", Requested: request, Used: Resources{Wall: 1000, CPU: 500}}
	if b.Reserve(Resources{}, b.Charge(), false) != "queued" || b.Reserved.Wall != 119000 || b.Reserved.CPU != 239500 || b.Reserved.DB != 1 {
		t.Fatal(b)
	}
	b.Reserved = Resources{}
	b.Used.DB = 1
	if b.Reserve(Resources{}, b.Charge(), false) != "pending_confirmation" || !slices.Equal(b.Exceeded, []string{"task.db_runs"}) {
		t.Fatal(b)
	}
	if b.Reserve(Resources{}, b.Charge(), true) != "queued" || b.Reserved.DB != 0 || b.Requested != request {
		t.Fatal(b)
	}
	b.Reserved = Resources{}
	b.Used.Wall = request.Wall
	if b.Reserve(Resources{}, b.Charge(), true) != "pending_confirmation" || !slices.Equal(b.Exceeded, []string{"task.wall_ms"}) {
		t.Fatal(b)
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
	key := Collection(Patch{}, in.Manifest)
	if key == "" {
		t.Fatal("missing projection")
	}
	in.Policy = new("alternative")
	if key != Collection(Patch{}, in.Manifest) {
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
	if Collection(Patch{}, in.Manifest) != "" {
		t.Fatal("unknown adapter fell back to activation")
	}
}
