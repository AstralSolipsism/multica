package releasegate

import (
	"fmt"
	"slices"
	"strings"

	"github.com/multica-ai/multica/server/internal/engineering/boundaries"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
)

type Policy struct {
	ReleaseGateMode  string `json:"release_gate_mode"`
	RequireReview    bool   `json:"require_review"`
	RequireQa        bool   `json:"require_qa"`
	RequireTests     bool   `json:"require_tests"`
	RequireBoundary  bool   `json:"require_boundary"`
	RequireDecisions bool   `json:"require_decisions"`
}

type MissingItem struct {
	Code     string `json:"code"`
	Detail   string `json:"detail"`
	Recovery string `json:"recovery_action"`
}

const BoundaryNotice = "Merges outside the managed proxy, including GitHub web merges, can only be audited after the event (external_merge_unverified)."

type TestReport struct {
	CheckID       string                 `json:"check_id,omitempty"`
	Boundary      string                 `json:"boundary_status,omitempty"`
	BoundaryScope *clauses.BoundaryScope `json:"boundary_scope,omitempty"`
	PR            string                 `json:"pull_request_id"`
	Number        int32                  `json:"number"`
	Head          string                 `json:"head_sha"`
	Base          string                 `json:"base_sha"`
	Digest        string                 `json:"contract_snapshot_sha256"`
	Targets       clauses.TestScope      `json:"clause_versions"`
	TestEvidence  []clauses.TestEvidence `json:"test_evidence"`
}

type Result struct {
	Patches []TestReport  `json:"patches,omitempty"`
	Mode    string        `json:"release_gate_mode"`
	Allowed bool          `json:"allowed"`
	Missing []MissingItem `json:"missing_items"`
	Notice  string        `json:"platform_merge_boundary_notice"`
}

type Input struct {
	Target             string
	PR                 string
	Expected           Patch
	Patches            []clauses.Patch
	BoundaryGaps       map[string]boundaries.Finding
	RestrictedRechecks map[string]bool
	Verdicts           []clauses.Verdict
	IncompleteContract bool
	OpenQuestion       bool
}

func (r *Result) miss(code, detail, recovery string) {
	r.Missing = append(r.Missing, MissingItem{code, detail, recovery})
	r.Allowed = r.Mode != "enforce"
}

const recheckRecovery = "Check the verdict list for the requested paths and ask an authorized QA reviewer to verify them independently."

// The audit outlives the caller's access to the request. Keep the PR and
// the reason, but only give the caller a direct link in the live response.
func (r Result) AuditMissing() []MissingItem {
	items := slices.Clone(r.Missing)
	for i, item := range items {
		if item.Code == "qa_recheck_required" {
			items[i].Recovery = recheckRecovery
		}
	}
	return items
}

func exempt(v *clauses.Verdict) bool {
	return v != nil && v.Outcome == "exempted" && v.Validity == "valid" && !v.SourceMismatch && strings.TrimSpace(v.Summary) != ""
}

func (r *Result) checkVerdict(pr, stage string, v *clauses.Verdict) {
	if v.Approved() || exempt(v) {
		return
	}
	reason := "missing"
	if v != nil {
		switch {
		case v.Validity != "valid":
			reason = v.Validity
		case v.SourceMismatch:
			reason = "source_mismatch"
		default:
			reason = v.Outcome
		}
	}
	r.miss(stage+"_"+reason, pr+stage+" decision is "+strings.ReplaceAll(reason, "_", " ")+".", "Record a current "+stage+" decision from the assigned reviewer for this patch and contract.")
}

func (r *Result) uncertainBoundary(prefix string, patch clauses.Patch, gap boundaries.Finding, recovery string) {
	detail := prefix + "Boundary report " + patch.CheckID + " has incomplete coverage."
	// Older reports have counts and rules but no recovery information.
	if gap.MissingBasis != "" {
		if gap.File != "" {
			detail += " " + gap.File
		}
		if gap.Line > 0 {
			detail += fmt.Sprintf(":%d", gap.Line)
		}
		if gap.Dependency != "" {
			detail += " (" + gap.Dependency + ")"
		}
		detail += " · Missing " + gap.MissingBasis + "."
		recovery = fmt.Sprintf("%s Run multica issue boundary-check run <issue-id> --pr %d --head-sha <head> --base-sha <base> --changed-files <file>.", gap.RecoveryAction, patch.Number)
	}
	r.miss("boundary_uncertain", detail, recovery)
}

// Evaluate each delivery PR separately. An issue without a linked patch has
// no code review obligations. An explicit merge must always name a live link.
func (p Policy) Evaluate(in Input) Result {
	r := Result{Mode: p.ReleaseGateMode, Allowed: true, Missing: []MissingItem{}, Notice: BoundaryNotice}
	if r.Mode == "off" || in.Target == "qa" && !p.RequireReview {
		return r
	}
	if in.IncompleteContract {
		r.miss("contract_unavailable", "A bound version is unavailable or outside its approved scope.", "Check access, approval and the issue's target bindings.")
	}
	if in.Target != "qa" && p.RequireDecisions && in.OpenQuestion {
		r.miss("open_question", "A human decision is pending.", "Answer or dismiss open question cards on the issue.")
	}
	matched := false
	for _, patch := range in.Patches {
		if patch.State == "closed" || in.Target == "merge" && patch.ID != in.PR {
			continue
		}
		matched = true
		prefix := fmt.Sprintf("PR #%d · ", patch.Number)
		if patch.Head == "" || patch.Base == "" || in.PR != "" && (patch.Head != in.Expected.Head || in.Expected.Base != "" && patch.Base != in.Expected.Base) {
			r.miss("stale_patch", prefix+"The comparison is unknown or changed.", "Refresh the linked PR and review its current head and base.")
			continue
		}
		reviews := clauses.LatestReviews(patch.ID, in.Verdicts)
		if a := reviews.Admission; a != nil && (a.Outcome == "blocked" || a.Outcome == "changes_requested") && p.RequireReview {
			r.checkVerdict(prefix, "admission", a)
		}
		if in.Target != "qa" {
			if in.RestrictedRechecks[patch.ID] {
				r.miss("contract_unavailable", prefix+"The QA recheck covers a restricted contract.", "Ask an authorized QA reviewer to verify the requested scope.")
			}
			for _, id := range reviews.PendingRechecks() {
				recovery := recheckRecovery
				if id != "" {
					recovery = "Verify the requested paths independently and record QA approval with --recheck-of " + id + "."
				}
				r.miss("qa_recheck_required", prefix+"A QA recheck is pending.", recovery)
			}
		}
		if exempt(reviews.Admission) {
			continue
		}
		if p.RequireReview {
			r.checkVerdict(prefix, "review", reviews.Review)
		}
		if in.Target == "qa" {
			continue
		}
		if p.RequireQa {
			r.checkVerdict(prefix, "qa", reviews.QA)
			if reviews.SameReviewer() {
				r.miss("independent_qa", prefix+"Review and QA have the same author.", "Ask an independent QA reviewer to verify this comparison.")
			}
		}
		passed, evidence := reviews.TestsPassed(patch, !in.IncompleteContract)
		r.Patches = append(r.Patches, TestReport{
			CheckID: patch.CheckID, Boundary: patch.Boundary, BoundaryScope: patch.BoundaryScope,
			PR: patch.ID, Number: patch.Number, Head: patch.Head, Base: patch.Base,
			Digest: patch.Digest, Targets: patch.Tests, TestEvidence: evidence,
		})
		if p.RequireTests && !passed {
			if reviews.MissingTestResult() {
				r.miss("tests_missing", prefix+"A confirmed test reference changed or is unavailable.", "Ask the reviewer or QA to renew the confirmation for this patch with --test-passed-ref.")
			} else {
				r.miss("tests_missing", prefix+"Test coverage is incomplete.", "Record --test-passed-ref on an approved review or QA verdict, or run all mapped tests on this patch.")
			}
		}
		if p.RequireBoundary && !in.IncompleteContract {
			const recover = "Run multica issue boundary-check run <issue-id> --pr <number> --worktree . --base-sha <base> on the current patch."
			switch {
			case patch.Boundary == "stale_patch":
				r.miss("boundary_stale", prefix+"The report belongs to an earlier comparison.", recover)
			case patch.StaleModel:
				r.miss("boundary_stale", prefix+"The model changed or could not be selected.", recover)
			case patch.Boundary == "violated":
				r.miss("boundary_violated", prefix+"A forbidden dependency was found.", "Resolve the reported dependency and rerun the boundary check.")
			case patch.Boundary == "passed_with_unknowns":
				r.uncertainBoundary(prefix, patch, in.BoundaryGaps[patch.CheckID], recover)
			case !patch.BoundarySatisfied():
				r.miss("boundary_missing", prefix+"No report matches this comparison.", recover)
			}
		}
	}
	if in.Target == "merge" && (in.PR == "" || !matched) {
		r.miss("pr_not_linked", "The target PR is not an active link.", "Select an active PR linked to this issue.")
	}
	return r
}
