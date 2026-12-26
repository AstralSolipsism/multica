// Package releasegate evaluates immutable review evidence against live targets.
package releasegate

import (
	"slices"

	"github.com/multica-ai/multica/server/internal/engineering/traceability"
)

type Patch struct {
	Head string `json:"head_sha"`
	Base string `json:"base_sha"`
}

type Contract struct {
	Digest  string                `json:"contract_snapshot_sha256"`
	Clauses []traceability.Clause `json:"clause_versions"`
	// An inapplicable binding must not turn into a signable empty contract.
	Incomplete bool `json:"-"`
}

func ReviewContract(receipt traceability.ContractAssemblyReceipt) Contract {
	return Contract{Digest: receipt.SnapshotSHA256, Clauses: append(slices.Clone(receipt.AssembledClauses), receipt.OmittedClauses...)}
}

type Review struct {
	Patch
	Contract
	ReviewedPaths []string `json:"reviewed_paths"`
}

type Assessment struct {
	Validity                string                `json:"validity"`
	IncrementalRecheckPaths []string              `json:"incremental_recheck_paths"`
	ScopeIncomplete         bool                  `json:"scope_incomplete,omitempty"`
	AffectedClauses         []traceability.Clause `json:"affected_clauses"`
}

// Older verdicts could include a draft. Approval can change the state
// without changing the semantic digest, but cannot validate that review.
func unapproved(c traceability.Clause) bool {
	return c.VersionState == "draft" || c.VersionState == "retired"
}

// Compare the same identities as Assemble, independently of presentation,
// delivery budgets and pending-to-effective promotion. Keep removed bindings
// visible using their last reviewed version.
func changedClauses(before, after []traceability.Clause) []traceability.Clause {
	type key struct{ project, clause, relation string }
	identity := func(c traceability.Clause) key {
		return key{c.TargetProjectID, c.ClauseID, c.RelationKind}
	}
	old := make(map[key]traceability.Clause, len(before))
	for _, c := range before {
		old[identity(c)] = c
	}
	changed := []traceability.Clause{}
	for _, c := range after {
		k := identity(c)
		if prev, ok := old[k]; !ok || unapproved(prev) || prev.SemanticVersionID != c.SemanticVersionID || prev.BasisSemanticID != c.BasisSemanticID {
			changed = append(changed, c)
		}
		delete(old, k)
	}
	for _, c := range before {
		if _, removed := old[identity(c)]; removed {
			changed = append(changed, c)
		}
	}
	return changed
}

// Assess never carries an approval across a patch change. A supplied delta
// includes new and deleted files as well as changes within the reviewed set.
// Without a complete diff, retain the old scope and any newly observed paths.
func Assess(review *Review, patch Patch, current Contract, paths []string, complete bool) Assessment {
	a := Assessment{Validity: "missing", IncrementalRecheckPaths: []string{}, AffectedClauses: []traceability.Clause{}}
	if review == nil {
		return a
	}
	a.Validity = "valid"
	if current.Incomplete || review.Digest != current.Digest || slices.ContainsFunc(review.Clauses, unapproved) {
		a.Validity = "stale_contract"
		a.AffectedClauses = changedClauses(review.Clauses, current.Clauses)
	}
	if patch != review.Patch || patch.Head == "" || patch.Base == "" {
		a.Validity = "stale_patch"
		a.ScopeIncomplete = !complete
		if !complete {
			paths = slices.Concat(review.ReviewedPaths, paths)
		} else {
			paths = append(a.IncrementalRecheckPaths, paths...)
		}
		slices.Sort(paths)
		a.IncrementalRecheckPaths = slices.Compact(paths)
	}
	return a
}
