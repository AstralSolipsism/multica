package clauses

import (
	"cmp"
	"crypto/sha256"
	"fmt"
	"slices"
	"time"
)

// Clause keeps the delivered version and its semantic identity separate.
// Bodies stay in the prompt. A receipt can be checked against the Wiki revision.
type Clause struct {
	TargetProjectID       string `json:"target_project_id"`
	ClauseID              string `json:"clause_id"`
	ClauseKey             string `json:"clause_key"`
	RelationKind          string `json:"relation_kind"`
	TargetClauseVersionID string `json:"target_clause_version_id"`
	SemanticVersionID     string `json:"semantic_version_id"`
	VersionState          string `json:"version_state"`
	PageSlug              string `json:"page_slug"`
	SectionAnchor         string `json:"section_anchor"`
	RevisionNumber        int32  `json:"revision_number"`
	Title                 string `json:"title"`
	Body                  string `json:"-"`
	BasisClauseVersionID  string `json:"basis_clause_version_id,omitempty"`
	BasisSemanticID       string `json:"basis_semantic_version_id,omitempty"`
	BasisAnchor           string `json:"basis_anchor,omitempty"`
	NewerClauseVersionID  string `json:"newer_clause_version_id,omitempty"`
	ChangeHint            string `json:"change_hint,omitempty"`
}

type ContractAssemblyReceipt struct {
	SnapshotSHA256   string   `json:"snapshot_sha256"`
	AssembledClauses []Clause `json:"assembled_clauses"`
	OmittedClauses   []Clause `json:"omitted_clauses"`
	BudgetRunes      int      `json:"budget_runes"`
	UsedRunes        int      `json:"used_runes"`
}

// SnapshotDigest orders the obligations in place and identifies the whole
// contract by its pinned semantics, independently of prompt rendering.
func SnapshotDigest(targets []Clause) string {
	if len(targets) == 0 {
		return ""
	}
	slices.SortFunc(targets, func(x, y Clause) int {
		return cmp.Or(cmp.Compare(x.TargetProjectID, y.TargetProjectID), cmp.Compare(x.ClauseID, y.ClauseID), cmp.Compare(x.RelationKind, y.RelationKind))
	})
	hash := sha256.New()
	for _, c := range targets {
		fmt.Fprintln(hash, c.TargetProjectID, c.ClauseID, c.RelationKind, c.BasisSemanticID, c.SemanticVersionID)
	}
	return fmt.Sprintf("%x", hash.Sum(nil))
}

// BoundaryScope records the basis of one check, never a projection of the
// latest model onto an older report.
type BoundaryScope struct {
	Repository    string   `json:"repository,omitempty"`
	Reason        string   `json:"reason,omitempty"`
	ExcludedPaths []string `json:"excluded_paths,omitempty"`
}

type Patch struct {
	Workspace     string         `json:"-"`
	Project       string         `json:"-"`
	Issue         string         `json:"-"`
	Kind          string         `json:"-"`
	ClauseID      string         `json:"-"`
	Tests         TestScope      `json:"-"`
	Checks        []CheckRun     `json:"-"`
	Rechecks      []*Verdict     `json:"-"`
	TestEvidence  []TestEvidence `json:"test_evidence"`
	Digest        string         `json:"contract_snapshot_sha256"`
	ID            string         `json:"pull_request_id"`
	Number        int32          `json:"number"`
	URL           string         `json:"html_url"`
	State         string         `json:"state"`
	Head          string         `json:"head_sha"`
	Base          string         `json:"base_sha"`
	CheckID       string         `json:"check_id,omitempty"`
	Boundary      string         `json:"boundary_status,omitempty"`
	BoundaryScope *BoundaryScope `json:"boundary_scope,omitempty"`
	ModelRevision int32          `json:"c4_revision_number,omitempty"`
	StaleModel    bool           `json:"stale_model,omitempty"`
}

func (p Patch) BoundarySatisfied() bool {
	switch p.Boundary {
	case "passed", "no_model":
		return true
	case "not_applicable":
		return p.CheckID != "" && p.BoundaryScope != nil && p.BoundaryScope.Repository != "" &&
			(p.BoundaryScope.Reason == "repository_out_of_scope" || p.BoundaryScope.Reason == "paths_out_of_scope")
	}
	return false
}

type Evidence struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	Revision    int64  `json:"revision,omitempty"`
	TestPassed  bool   `json:"test_passed,omitempty"`
	Unavailable bool   `json:"unavailable,omitempty"`
}

type Reviewer struct {
	ActorType string `json:"actor_type"`
	ActorID   string `json:"actor_id"`
}

// A verdict carries its own delivered heading. Rebinding an issue must not
// move an old approval to the current page or the current target.
type Verdict struct {
	Reviewer
	// A scoped request and each answer to it share the request verdict ID.
	RecheckID      string     `json:"qa_recheck_id,omitempty"`
	HiddenRequest  bool       `json:"-"`
	SourceMismatch bool       `json:"source_mismatch,omitempty"`
	ID             string     `json:"id"`
	PR             string     `json:"pull_request_id"`
	Head           string     `json:"head_sha"`
	Base           string     `json:"base_sha"`
	Stage          string     `json:"stage_kind"`
	Outcome        string     `json:"verdict"`
	Validity       string     `json:"validity"`
	Latest         bool       `json:"latest"`
	Summary        string     `json:"summary,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
	Clause         Clause     `json:"clause"`
	Evidence       []Evidence `json:"evidence_refs"`
}

// A visible answer stays scoped when its request ID cannot be shown.
func (v Verdict) IsRecheck() bool {
	return v.RecheckID != "" || v.HiddenRequest
}

// PatchReviews keeps the actual decisions (including exemptions and reasons)
// separate from the requirements of a particular release operation.
type PatchReviews struct {
	Admission, Review, QA *Verdict
	Rechecks              []*Verdict
}

// LatestReviews consumes a newest-first timeline. A re-review replaces a
// primary review even when the new verdict does not grant approval.
func LatestReviews(pr string, verdicts []Verdict) PatchReviews {
	var result PatchReviews
	// Assign oldest first so the newest decision wins in every slot.
	for i := range slices.Backward(verdicts) {
		v := &verdicts[i]
		if v.PR != pr || !v.Latest {
			continue
		}
		switch v.Stage {
		case "primary_review", "re_review":
			result.Review = v
		case "qa":
			if v.IsRecheck() {
				result.Rechecks = append(result.Rechecks, v)
			} else {
				result.QA = v
			}
		case "admission":
			result.Admission = v
		}
	}
	return result
}

// Each request has its own latest decision. A scoped approval cannot
// replace the general QA decision or clear a separate request.
func (r PatchReviews) PendingRechecks() []string {
	var pending []string
	for _, v := range r.Rechecks {
		if !v.Approved() || v.MissingTestResult() || r.Review.Approved() && r.Review.Reviewer == v.Reviewer {
			pending = append(pending, v.RecheckID)
		}
	}
	return pending
}

func (v *Verdict) Approved() bool {
	return v != nil && v.Validity == "valid" && v.Outcome == "approved" && !v.SourceMismatch
}

func (r PatchReviews) SameReviewer() bool {
	return r.Review.Approved() && r.QA.Approved() && r.Review.Reviewer == r.QA.Reviewer
}

func (v Verdict) MissingTestResult() bool {
	return slices.ContainsFunc(v.Evidence, func(e Evidence) bool { return e.TestPassed && e.Unavailable })
}
