package intentreplay

import (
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
	if b.Reserve(Resources{}, Resources{}) != "queued" {
		t.Fatal(b)
	}
	concurrent := b.Charge()
	next := Budget{Scope: "turn", Requested: b.Requested}
	if next.Reserve(concurrent, concurrent) != "pending_confirmation" || !slices.Equal(next.Exceeded, []string{"task.db_runs"}) || next.Reserved != (Resources{}) {
		t.Fatal(next)
	}
	b.Used = Resources{Wall: 8, CPU: 4, Memory: 128, DB: 1}
	b.Reserved = Resources{}
	if b.Charge() != (Resources{Wall: 8, CPU: 4, DB: 1}) {
		t.Fatal(b)
	}
	if next.Reserve(Resources{DB: 4}, Resources{}) != "pending_confirmation" || !slices.Equal(next.Exceeded, []string{"session.db_runs"}) {
		t.Fatal(next)
	}
	next.Decision = &Decision{Grant: Resources{DB: 1}}
	if next.Reserve(Resources{DB: 4}, Resources{}) != "queued" {
		t.Fatal(next)
	}
}
