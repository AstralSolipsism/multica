package traceability

import (
	"slices"
	"time"

	"github.com/multica-ai/multica/server/internal/engineering/c4"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
)

type State string

const (
	Unregistered      State = "unregistered"
	Unverified        State = "unverified"
	Verified          State = "verified"
	NeedsConfirmation State = "needs_confirmation"
)

func (s State) Valid() bool {
	return s == Unregistered || s == Unverified || s == Verified || s == NeedsConfirmation
}

type Verification struct {
	IssueID   string    `json:"issue_id"`
	PR        string    `json:"pull_request_id"`
	VerdictID string    `json:"verdict_id"`
	Stage     string    `json:"stage_kind"`
	Revision  int32     `json:"revision_number"`
	At        time.Time `json:"created_at"`
}

type Cells struct {
	Implementation State `json:"implementation"`
	Tests          State `json:"tests"`
	Review         State `json:"review"`
	QA             State `json:"qa"`
}

type Assessment struct {
	Current State `json:"current_applicability"`
	Cells   Cells `json:"cells"`
}

type Matrix struct {
	Components []c4.Reference `json:"components"`
	Current    State          `json:"current_applicability"`
	History    []Verification `json:"historical_verifications"`
	Restricted int            `json:"restricted_cross_project_count"`
}

func (m *Matrix) Classify(states []State) {
	slices.SortStableFunc(m.History, func(a, b Verification) int { return b.At.Compare(a.At) })
	switch {
	case m.Restricted > 0 || slices.Contains(states, NeedsConfirmation) || m.changedComponent():
		m.Current = NeedsConfirmation
	case slices.Contains(states, Verified) && !slices.Contains(states, Unverified):
		m.Current = Verified
	case len(states) != 0 || len(m.Components) != 0:
		m.Current = Unverified
	default:
		m.Current = Unregistered
	}
}

func (m *Matrix) changedComponent() bool {
	return slices.ContainsFunc(m.Components, func(c c4.Reference) bool { return c.Status != "active" })
}

// Assess one binding. Never mix approvals from different PRs.
func (m *Matrix) Assess(issue string, applicable bool, patches []clauses.Patch, verdicts []clauses.Verdict) Assessment {
	cells := Cells{Unregistered, Unverified, Unverified, Unverified}
	if len(patches) != 0 {
		cells.Implementation = Unverified
	}
	for _, v := range verdicts {
		if v.Outcome == "approved" && v.Stage != "admission" {
			m.History = append(m.History, Verification{issue, v.PR, v.ID, v.Stage, v.Clause.RevisionNumber, v.CreatedAt})
		}
	}
	missingTest := slices.ContainsFunc(m.Components, func(c c4.Reference) bool { return c.Contract && len(c.Tests) == 0 })
	changed := m.changedComponent() || slices.ContainsFunc(patches, func(p clauses.Patch) bool { return p.State != "closed" && p.StaleModel })
	current := applicable && !changed
	implementation, reviews, qas, tests := true, true, true, true
	linked := false
	for i, p := range patches {
		if p.State == "closed" {
			continue
		}
		linked = true
		ready := current && p.Head != "" && p.Base != "" && (p.Boundary == "passed" || p.Boundary == "no_model")
		r := clauses.LatestReviews(p.ID, verdicts)
		if len(p.Rechecks) > 0 {
			r.Rechecks = p.Rechecks
		}
		if v := r.Admission; v != nil && (v.Outcome == "blocked" || v.Outcome == "changes_requested") {
			ready = false
		}
		implementation = implementation && ready && (r.Review.Approved() || r.QA.Approved())
		reviews = reviews && current && r.Review.Approved()
		qas = qas && current && r.QA.Approved() && !r.SameReviewer() && len(r.PendingRechecks()) == 0
		passed, evidence := r.TestsPassed(p, applicable)
		patches[i].TestEvidence = evidence
		tests = tests && current && !missingTest && passed
	}
	if linked && implementation {
		cells.Implementation = Verified
	}
	if linked && tests {
		cells.Tests = Verified
	}
	if linked && reviews {
		cells.Review = Verified
	}
	if linked && qas {
		cells.QA = Verified
	}
	result := Assessment{Unverified, cells}
	if linked && implementation && tests && reviews && qas {
		result.Current = Verified
	} else if changed || slices.ContainsFunc(verdicts, func(v clauses.Verdict) bool {
		return v.Outcome == "approved" && (!current || v.Validity != "valid" || v.MissingTestResult())
	}) {
		result.Current = NeedsConfirmation
		for _, cell := range []*State{&result.Cells.Implementation, &result.Cells.Tests, &result.Cells.Review, &result.Cells.QA} {
			if *cell != Verified {
				*cell = NeedsConfirmation
			}
		}
	}
	return result
}
