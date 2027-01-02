package engineering

import "slices"

func ReviewStages() []string {
	return []string{"admission", "primary_review", "re_review", "qa"}
}

// ReviewDecision contains only constraints the CLI and API can check before
// resolving a reviewer, a linked patch or the contents of any evidence.
type ReviewDecision struct {
	Stage, Verdict                string
	RequestRecheck, AnswerRecheck bool
	HasReason, TestPassed         bool
}

func (d ReviewDecision) InvalidCode() string {
	if !slices.Contains(ReviewStages(), d.Stage) || !slices.Contains([]string{"approved", "changes_requested", "exempted", "blocked"}, d.Verdict) {
		return "invalid_review_verdict"
	}
	if d.RequestRecheck && (d.Stage != "qa" || d.Verdict != "blocked" || !d.HasReason) ||
		d.AnswerRecheck && (d.Stage != "qa" || d.Verdict != "approved") {
		return "invalid_qa_recheck"
	}
	if d.TestPassed && (d.Stage == "admission" || d.Verdict != "approved") {
		return "invalid_review_evidence"
	}
	return ""
}
