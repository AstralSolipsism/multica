package clauses

import "time"

// TestScope is the set of obligations selected for one delivery. A matrix
// binding projects it onto one clause, a release needs the whole set.
type TestScope []TestClause

type TestClause struct {
	Project string     `json:"target_project_id"`
	ID      string     `json:"clause_id"`
	Version string     `json:"target_clause_version_id"`
	Items   []TestItem `json:"-"`
	Missing bool       `json:"-"`
}

type TestItem struct {
	Component string `json:"component_fqn"`
	Test      string `json:"test"`
	Model     string `json:"c4_revision_id"`
}

type CheckRun struct {
	Head, Base, SnapshotHead, RunHead string    `json:"-"`
	StatusContext                     bool      `json:"-"`
	FetchedAt                         time.Time `json:"snapshot_fetched_at"`
	Ordinal                           int32     `json:"ordinal"`
	Name                              string    `json:"name"`
	Status                            string    `json:"status"`
	Conclusion                        string    `json:"conclusion"`
	DetailsURL                        string    `json:"details_url,omitempty"`
}

type TestEvidence struct {
	Source   string `json:"source"`
	Accepted bool   `json:"accepted"`
	*Evidence
	*Reviewer
	VerdictID string `json:"verdict_id,omitempty"`
	Stage     string `json:"stage_kind,omitempty"`
	ClauseID  string `json:"clause_id,omitempty"`
	*TestItem
	*CheckRun
}

// A changed confirmation requires a new decision even if CI also passed.
func (r PatchReviews) MissingTestResult() bool {
	return r.Review.Approved() && r.Review.MissingTestResult() || r.QA.Approved() && r.QA.MissingTestResult()
}

// TestsPassed returns the decision and the exact records behind it together.
// The caller has already selected the latest decisions for this comparison.
func (r PatchReviews) TestsPassed(p Patch, current bool) (bool, []TestEvidence) {
	evidence := []TestEvidence{}
	current = current && p.Head != "" && p.Base != ""
	attested := false
	for _, v := range []*Verdict{r.Admission, r.Review, r.QA} {
		if v == nil || v.Validity != "valid" {
			continue
		}
		for _, ref := range v.Evidence {
			e := TestEvidence{Source: "reference", VerdictID: v.ID, Stage: v.Stage, Evidence: &ref}
			if ref.TestPassed && v != r.Admission {
				e.Source, e.Reviewer = "review_attested", &v.Reviewer
				if current && v.Approved() {
					e.Accepted = !ref.Unavailable
					attested = attested || e.Accepted
				}
			}
			evidence = append(evidence, e)
		}
	}
	if len(p.Checks) == 0 {
		return attested && !r.MissingTestResult(), evidence
	}
	// GitHub permits duplicate names, including reruns. Never select a
	// convenient success from an ambiguous group or a legacy status context.
	runs := map[string]*CheckRun{}
	for _, c := range p.Checks {
		if c.StatusContext || c.FetchedAt.IsZero() || c.Head != p.Head || c.Base != p.Base || c.SnapshotHead != p.Head || c.RunHead != p.Head {
			continue
		}
		if _, seen := runs[c.Name]; seen {
			runs[c.Name] = nil
		} else {
			runs[c.Name] = &c
		}
	}
	names := map[string]int{}
	for _, c := range p.Tests {
		for _, item := range c.Items {
			names[item.Test]++
		}
	}
	covered, required := true, false
	for _, clause := range p.Tests {
		if p.ClauseID != "" && clause.ID != p.ClauseID {
			continue
		}
		required = true
		covered = covered && !clause.Missing && len(clause.Items) > 0
		for _, item := range clause.Items {
			run := runs[item.Test]
			if run == nil || names[item.Test] != 1 {
				covered = false
				continue
			}
			ok := current && run.Status == "completed" && run.Conclusion == "success"
			evidence = append(evidence, TestEvidence{Source: "ci", Accepted: ok, ClauseID: clause.ID, TestItem: &item, CheckRun: run})
			covered = covered && ok
		}
	}
	return current && !r.MissingTestResult() && (attested || required && covered), evidence
}
