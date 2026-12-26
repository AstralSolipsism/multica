package traceability

import (
	"strconv"
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
)

func TestTraceabilityAndZeroRepoImpact(t *testing.T) {
	t.Run("Wiki-only traversal", func(t *testing.T) {
		pages := []engineering.WikiPageContent{{Slug: "rules", Content: "## [BR-4] Terms"}}
		for i := range 100 {
			pages = append(pages, engineering.WikiPageContent{Slug: "caller-" + strconv.Itoa(i), Content: "[[rules#BR-4]]"})
		}
		preview := NewImpactPreview("rules", 1, 2, "saved")
		preview.Callers(engineering.NewWikiIndex(pages), "rules", "BR-4", nil)
		if len(preview.Paths) != 100 || preview.Uncertainties.Truncated {
			t.Fatal(preview.Uncertainties)
		}
		before := c4.C4CanvasModel{Elements: []c4.Element{{ID: "orders", Metadata: map[string]any{"test": "old.go"}}}}
		after := c4.C4CanvasModel{Elements: []c4.Element{{ID: "orders", Metadata: map[string]any{"test": "new.go"}}}}
		preview.CompareModel(before, after, ImpactSelection{}, false)
		preview.Classify()
		if preview.Outcome != "affected" || len(preview.Changes) != 1 || preview.Changes[0].Element.Before.Metadata["test"] != "old.go" {
			t.Fatal(preview.Changes)
		}
	})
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
