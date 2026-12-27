package releasegate

import (
	"slices"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/traceability"
)

func TestVerdictPatchDelta(t *testing.T) {
	r := &Review{Patch: Patch{"head", "base"}, ReviewedPaths: []string{"a", "b"}}
	if got := Assess(nil, r.Patch, Contract{}, nil, false); got.Validity != "missing" {
		t.Fatal(got)
	}
	for _, patch := range []Patch{{"fix", "base"}, {"head", "rebase"}, {}} {
		got := Assess(r, patch, Contract{}, []string{"new", "b", "b"}, true)
		if got.Validity != "stale_patch" || got.ScopeIncomplete || !slices.Equal(got.IncrementalRecheckPaths, []string{"b", "new"}) {
			t.Fatal(got)
		}
		got = Assess(r, patch, Contract{}, nil, true)
		if got.Validity != "stale_patch" || got.ScopeIncomplete || got.IncrementalRecheckPaths == nil || len(got.IncrementalRecheckPaths) != 0 {
			t.Fatal(got)
		}
		got = Assess(r, patch, Contract{}, []string{"new", "b"}, false)
		if !got.ScopeIncomplete || !slices.Equal(got.IncrementalRecheckPaths, []string{"a", "b", "new"}) {
			t.Fatal(got)
		}
	}
	if !slices.Equal(r.ReviewedPaths, []string{"a", "b"}) {
		t.Fatal("mutated reviewed paths")
	}
}

func TestVerdictApplicableSemantics(t *testing.T) {
	contract := func(clauses ...traceability.Clause) Contract {
		return ReviewContract(traceability.Assemble("issue", clauses).ContractAssemblyReceipt)
	}
	c := traceability.Clause{ClauseID: "BR-4", RelationKind: "changes", BasisSemanticID: "v1", SemanticVersionID: "v2", Body: strings.Repeat("x", traceability.ContractBudget)}
	other := traceability.Clause{ClauseID: "BR-4", RelationKind: "verifies", SemanticVersionID: "v1"}
	r := &Review{Patch: Patch{"head", "base"}, Contract: contract(c, other)}
	c.TargetClauseVersionID = "editorial"
	c.VersionState = "effective"
	c.Body = "Shorter facts"
	if got := Assess(r, r.Patch, contract(other, c), nil, false); got.Validity != "valid" || len(got.AffectedClauses) != 0 {
		t.Fatal(got)
	}
	draft := c
	draft.VersionState = "draft"
	prior := &Review{Patch: r.Patch, Contract: contract(draft, other)}
	if got := Assess(prior, r.Patch, contract(other, c), nil, false); got.Validity != "stale_contract" || len(got.AffectedClauses) != 1 {
		t.Fatal("approval retroactively validated a draft review", got)
	}
	c.SemanticVersionID = "v3"
	for _, live := range []Contract{contract(c, other), contract(other)} {
		got := Assess(r, r.Patch, live, nil, false)
		if got.Validity != "stale_contract" || len(got.AffectedClauses) != 1 || got.AffectedClauses[0].RelationKind != "changes" || len(got.IncrementalRecheckPaths) != 0 {
			t.Fatal(got)
		}
	}
	c.SemanticVersionID, c.BasisSemanticID = "v2", "v0"
	if got := Assess(r, Patch{"fix", "base"}, contract(c, other), nil, false); got.Validity != "stale_patch" || len(got.AffectedClauses) != 1 {
		t.Fatal(got)
	}
}
