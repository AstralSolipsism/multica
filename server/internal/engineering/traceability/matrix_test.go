package traceability

import (
	"slices"
	"strconv"
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
)

func TestTraceabilityAndZeroRepoImpact(t *testing.T) {
	t.Run("a reused version keeps the newer revision's edit in either direction", func(t *testing.T) {
		sections := map[int32][]ClauseSnapshot{
			5: {{Section: clauses.Sections("rules", "## [BR-4] Window\n21 days")[0], Semantic: "v3", Edit: "contract_change"}},
			6: {{Section: clauses.Sections("rules", "## [BR-4] Window\n**21 days**")[0], Semantic: "v3", Edit: "editorial"}},
		}
		for _, pair := range [][2]int32{{5, 6}, {6, 5}} {
			p := NewImpactPreview("rules", pair[0], pair[1], "saved")
			p.CompareSections(sections[p.From], sections[p.To], ImpactSelection{}, "", false)
			p.Classify()
			if len(p.Changes) != 1 || p.Changes[0].Edit != "editorial" || p.Outcome != "confirmed_no_impact" {
				t.Fatal(p)
			}
		}
	})
	t.Run("Wiki-only traversal", func(t *testing.T) {
		pages := []engineering.WikiPageContent{{Slug: "rules", Content: "## [BR-4] Terms"}}
		for i := range 99 {
			pages = append(pages, engineering.WikiPageContent{Slug: "caller-" + strconv.Itoa(i), Content: "## Use\n[[rules#BR-4]]"})
		}
		pages = append(pages, engineering.WikiPageContent{Slug: "client", Content: "## Client\n[[caller-0#Use]]"})
		preview := NewImpactPreview("rules", 1, 2, "saved")
		preview.Callers(engineering.NewWikiIndex(pages), "rules", "BR-4", nil)
		if len(preview.Paths) != 100 || preview.Uncertainties.Truncated ||
			!slices.Equal(preview.Paths[99], []string{"rules#BR-4", "caller-0#Use", "client#Client"}) {
			t.Fatal(preview.Paths, preview.Uncertainties)
		}
		pages = append(pages, engineering.WikiPageContent{Slug: "extra", Content: "[[rules#BR-4]]"})
		limited := NewImpactPreview("rules", 1, 2, "saved")
		limited.Callers(engineering.NewWikiIndex(pages), "rules", "BR-4", nil)
		limited.Classify()
		if len(limited.Paths) != 100 || !limited.Uncertainties.Truncated || limited.Outcome != "insufficient_coverage" {
			t.Fatal(limited.Uncertainties, limited.Outcome)
		}
		before := c4.C4CanvasModel{Elements: []c4.Element{{ID: "orders", Metadata: map[string]any{"test": "old.go"}}}}
		after := c4.C4CanvasModel{Elements: []c4.Element{{ID: "orders", Metadata: map[string]any{"test": "new.go"}}}}
		preview.CompareModel(before, after, ImpactSelection{}, false)
		preview.Classify()
		if preview.Outcome != "affected" || len(preview.Changes) != 1 || preview.Changes[0].Element.Before.Metadata["test"] != "old.go" {
			t.Fatal(preview.Changes)
		}
	})
	t.Run("directed C4 projection", func(t *testing.T) {
		model := c4.C4CanvasModel{Edges: []c4.Edge{
			{Source: "web.ui", Target: "app.api"},
			{Source: "web.ui", Target: "apple.api"},
			{Source: "app.api", Target: "web.ui"},
			{Source: "app.jobs", Target: "app.api"},
		}}
		scope := ImpactSelection{Source: "web", Target: "app"}
		preview := NewImpactPreview("map", 0, 1, "saved")
		preview.CompareModel(c4.C4CanvasModel{}, model, scope, true)
		if len(preview.Changes) != 1 || preview.Changes[0].Ref != "web.ui → app.api" {
			t.Fatal(preview.Changes)
		}
		if preview.CompareModel(model, model, ImpactSelection{Source: "app", Target: "app.api"}, false) {
			t.Fatal("a sibling dependency cannot stand in for a parent-child relation")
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
	patch := clauses.Patch{ID: "one", Head: "head", Base: "base", Boundary: "passed"}
	review := clauses.Verdict{Reviewer: clauses.Reviewer{ActorType: "agent", ActorID: "reviewer"}, PR: "one", Stage: "primary_review", Latest: true, Validity: "valid", Outcome: "approved", Clause: clauses.Clause{RevisionNumber: 1}}
	qa := review
	qa.Stage = "qa"
	qa.ActorID = "tester"
	check := func(want State, patches ...clauses.Patch) {
		t.Helper()
		m.History = nil
		got := m.Assess("issue", true, patches, []clauses.Verdict{review, qa})
		m.Classify([]State{got.Current})
		if m.Current != want || len(m.History) != 2 || m.History[0].Revision != 1 {
			t.Fatalf("want %s, got %+v", want, m)
		}
	}
	check(Unverified, patch)
	qa.Evidence = []clauses.Evidence{{Kind: "attachment", ID: "file"}}
	check(Unverified, patch)
	qa.Evidence[0].TestPassed = true
	check(Verified, patch)
	outside := patch
	outside.Boundary, outside.CheckID = "not_applicable", "check"
	outside.BoundaryScope = &clauses.BoundaryScope{Repository: "github.com/org/tools", Reason: "repository_out_of_scope"}
	if got := m.Assess("issue", true, []clauses.Patch{outside}, nil); got.Current == Verified || got.Cells.Implementation == Verified {
		t.Fatal(got)
	}
	check(Verified, outside)
	outside.BoundaryScope = nil
	check(Unverified, outside)
	qa.Evidence[0].Unavailable = true
	check(NeedsConfirmation, patch)
	qa.Evidence = append(qa.Evidence, clauses.Evidence{Kind: "comment", ID: "result", TestPassed: true})
	check(NeedsConfirmation, patch)
	qa.Evidence[0].TestPassed = false
	check(Verified, patch)
	again := qa
	again.Stage = "re_review"
	if got := m.Assess("issue", true, []clauses.Patch{patch}, []clauses.Verdict{again, qa, review}); got.Current != Unverified || got.Cells.QA == Verified || got.Cells.Tests != Verified {
		t.Fatal(got)
	}
	again.ActorType = "member"
	if got := clauses.LatestReviews("one", []clauses.Verdict{again, qa, review}); got.SameReviewer() {
		t.Fatal(got)
	}
	qa.SourceMismatch = true
	check(Unverified, patch)
	qa.SourceMismatch = false
	qa.PR = "two"
	other := patch
	other.ID = qa.PR
	check(Unverified, patch, other)
	if got := m.Assess("issue", true, []clauses.Patch{patch, other}, []clauses.Verdict{review, qa}); got.Cells.Implementation != Verified || got.Cells.Review == Verified || got.Cells.QA == Verified || got.Cells.Tests == Verified {
		t.Fatal(got)
	}
	qa.PR = "one"
	other.State = "closed"
	check(Verified, patch, other)
	block := clauses.Verdict{PR: "one", Stage: "re_review", Latest: true, Validity: "valid", Outcome: "changes_requested"}
	if got := m.Assess("issue", true, []clauses.Patch{patch}, []clauses.Verdict{block, review, qa}); got.Cells.Review == Verified || got.Current != Unverified {
		t.Fatal(got)
	}
	block.Stage = "admission"
	if got := m.Assess("issue", true, []clauses.Patch{patch}, []clauses.Verdict{block, review, qa}); got.Cells.Implementation == Verified || got.Current != Unverified {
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
