package traceability

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/c4"
)

func TestTraceabilityAndZeroRepoImpact(t *testing.T) {
	m := Matrix{}
	m.Classify(nil)
	if m.Current != Unregistered {
		t.Fatal(m)
	}
	m.Components = []c4.Reference{(c4.Component{FQN: "orders", Contract: true, Tests: []string{"orders_test.go::TestOrder"}}).Reference()}
	m.Classify(nil)
	if m.Current != Unverified {
		t.Fatal(m)
	}
	patch := Patch{ID: "one", Head: "head", Base: "base", Boundary: "passed"}
	review := Verdict{PR: "one", Stage: "primary_review", Latest: true, Validity: "valid", Outcome: "approved", Clause: Clause{RevisionNumber: 1}}
	qa := review
	qa.Stage = "qa"
	qa.Evidence = []Evidence{{Kind: "attachment", ID: "file"}}
	check := func(want State, patches ...Patch) {
		t.Helper()
		m.History = nil
		got := m.Assess("issue", true, patches, []Verdict{review, qa})
		m.Classify([]State{got.Current})
		if m.Current != want || len(m.History) != 2 || m.History[0].Revision != 1 {
			t.Fatalf("want %s, got %+v", want, m)
		}
	}
	check(Verified, patch)
	qa.PR = "two"
	other := patch
	other.ID = qa.PR
	check(Unverified, patch, other)
	if got := m.Assess("issue", true, []Patch{patch, other}, []Verdict{review, qa}); got.Cells.Implementation != Verified || got.Cells.Review == Verified || got.Cells.QA == Verified || got.Cells.Tests == Verified {
		t.Fatal(got)
	}
	qa.PR = "one"
	other.State = "closed"
	check(Verified, patch, other)
	block := Verdict{PR: "one", Stage: "re_review", Latest: true, Validity: "valid", Outcome: "changes_requested"}
	if got := m.Assess("issue", true, []Patch{patch}, []Verdict{block, review, qa}); got.Cells.Review == Verified || got.Current != Unverified {
		t.Fatal(got)
	}
	block.Stage = "admission"
	if got := m.Assess("issue", true, []Patch{patch}, []Verdict{block, review, qa}); got.Cells.Implementation == Verified || got.Current != Unverified {
		t.Fatal(got)
	}
	patch.Boundary = "violated"
	check(Unverified, patch)
	patch.Boundary = "passed"
	review.Validity = "stale_contract"
	check(NeedsConfirmation, patch)
	review.Validity = "valid"
	m.Components[0].Status = "renamed"
	check(NeedsConfirmation, patch)
	m.Components[0].Status = "active"
	m.Restricted = 1
	check(NeedsConfirmation, patch)
}
