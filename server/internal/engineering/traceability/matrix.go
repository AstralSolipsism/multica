package traceability

import (
	"slices"
	"time"

	"github.com/multica-ai/multica/server/internal/engineering/c4"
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

type Patch struct {
	ID            string `json:"pull_request_id"`
	Number        int32  `json:"number"`
	URL           string `json:"html_url"`
	State         string `json:"state"`
	Head          string `json:"head_sha"`
	Base          string `json:"base_sha"`
	CheckID       string `json:"check_id,omitempty"`
	Boundary      string `json:"boundary_status,omitempty"`
	ModelRevision int32  `json:"c4_revision_number,omitempty"`
	StaleModel    bool   `json:"stale_model,omitempty"`
}

type Evidence struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	Revision    int64  `json:"revision,omitempty"`
	Unavailable bool   `json:"unavailable,omitempty"`
}

// A verdict carries its own delivered heading. Rebinding an issue must not
// move an old approval to the current page or the current target.
type Verdict struct {
	ID        string     `json:"id"`
	PR        string     `json:"pull_request_id"`
	Head      string     `json:"head_sha"`
	Base      string     `json:"base_sha"`
	Stage     string     `json:"stage_kind"`
	Outcome   string     `json:"verdict"`
	Validity  string     `json:"validity"`
	Latest    bool       `json:"latest"`
	Summary   string     `json:"summary,omitempty"`
	CreatedAt time.Time  `json:"created_at"`
	Clause    Clause     `json:"clause"`
	Evidence  []Evidence `json:"evidence_refs"`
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

// Assess one binding. Verdicts are newest first. A re-review and a primary
// review compete for the same cell. Never mix approvals from different PRs.
func (m *Matrix) Assess(issue string, applicable bool, patches []Patch, verdicts []Verdict) Assessment {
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
	changed := m.changedComponent() || slices.ContainsFunc(patches, func(p Patch) bool { return p.State != "closed" && p.StaleModel })
	current := applicable && !changed
	implementation, reviews, qas, tests := true, true, true, true
	linked := false
	for _, p := range patches {
		if p.State == "closed" {
			continue
		}
		linked = true
		ready := current && p.Head != "" && p.Base != "" && (p.Boundary == "passed" || p.Boundary == "no_model")
		var review, qa, evidence, unavailable bool
		seen := map[string]bool{}
		for _, v := range verdicts {
			if v.PR != p.ID || !v.Latest {
				continue
			}
			stage := v.Stage
			if stage == "re_review" {
				stage = "primary_review"
			}
			if seen[stage] {
				continue
			}
			seen[stage] = true
			approved := current && v.Outcome == "approved" && v.Validity == "valid"
			switch stage {
			case "primary_review":
				review = approved
			case "qa":
				qa = approved
			case "admission":
				if v.Outcome == "blocked" || v.Outcome == "changes_requested" {
					ready = false
				}
				continue
			}
			if approved && len(v.Evidence) > 0 {
				evidence = true
				unavailable = unavailable || v.missingEvidence()
			}
		}
		implementation = implementation && ready && (review || qa)
		reviews = reviews && review
		qas = qas && qa
		tests = tests && evidence && !missingTest && !unavailable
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
	} else if changed || slices.ContainsFunc(verdicts, func(v Verdict) bool {
		return v.Outcome == "approved" && (!current || v.Validity != "valid" || v.missingEvidence())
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

func (v Verdict) missingEvidence() bool {
	return slices.ContainsFunc(v.Evidence, func(e Evidence) bool { return e.Unavailable })
}
