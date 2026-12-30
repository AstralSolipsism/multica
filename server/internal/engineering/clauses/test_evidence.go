package clauses

import (
	"slices"
	"time"
)

// TestScope is the set of obligations selected for one delivery. A matrix
// binding projects it onto one clause, a release needs the whole set.
type TestScope []TestClause

type TestClause struct {
	Project  string            `json:"target_project_id"`
	ID       string            `json:"clause_id"`
	Version  string            `json:"target_clause_version_id"`
	Semantic string            `json:"semantic_version_id,omitempty"`
	Items    []TestItem        `json:"-"`
	Explicit map[TestItem]bool `json:"-"`
	Gaps     []TestEvidence    `json:"-"`
}

type TestItem struct {
	Component string `json:"component_fqn"`
	Test      string `json:"test"`
	Model     string `json:"c4_revision_id"`
}

// TestPin is frozen per linked issue before a case starts. Never expand
// the visible scope of one delivery with pins from another.
type TestPin struct {
	Workspace string `json:"workspace_id"`
	Project   string `json:"project_id"`
	Issue     string `json:"issue_id"`
	Kind      string `json:"pull_request_kind"`
	PR        string `json:"pull_request_id"`
	URL       string `json:"pull_request_url"`
	Head      string `json:"head_sha"`
	Base      string `json:"base_sha"`
	Digest    string `json:"contract_snapshot_sha256"`
	Target    string `json:"target_project_id"`
	Clause    string `json:"clause_id"`
	Version   string `json:"target_clause_version_id"`
	Semantic  string `json:"semantic_version_id"`
	// A legacy Cartesian pin cannot prove an explicit binding was frozen.
	Explicit bool `json:"explicit_binding,omitempty"`
	TestItem
}

func (p Patch) Pin(c TestClause, item TestItem) TestPin {
	return TestPin{
		Workspace: p.Workspace, Project: p.Project, Issue: p.Issue, Kind: p.Kind, PR: p.ID, URL: p.URL,
		Head: p.Head, Base: p.Base, Digest: p.Digest, Target: c.Project, Clause: c.ID,
		Version: c.Version, Semantic: c.Semantic, TestItem: item, Explicit: c.Explicit[item],
	}
}

// Only explicit pairs can share an entry. Check the full issue scope both
// before freezing pins and before projecting an individual matrix row.
func (scope TestScope) AmbiguousTests() map[string]bool {
	seen, ambiguous := map[string]bool{}, map[string]bool{}
	for _, c := range scope {
		for _, item := range c.Items {
			explicit := c.Explicit[item]
			if previous, ok := seen[item.Test]; ok && (!explicit || !previous) {
				ambiguous[item.Test] = true
			}
			seen[item.Test] = explicit
		}
	}
	return ambiguous
}

// A formatting-only revision retains its original evidence and provenance.
func (pin TestPin) Matches(current TestPin) bool {
	current.Version = pin.Version
	return pin == current
}

type RunIdentity struct {
	RunID       int64             `json:"run_id"`
	Attempt     int64             `json:"attempt"`
	CheckID     int64             `json:"check_run_id"`
	Commit      string            `json:"commit_sha"`
	Environment map[string]string `json:"environment"`
	ReportRef   string            `json:"report_ref"`
	FrozenAt    time.Time         `json:"frozen_at"`
}

type TestCase struct {
	Test     string    `json:"test"`
	CaseID   string    `json:"case_id"`
	Started  time.Time `json:"started_at"`
	Finished time.Time `json:"finished_at"`
	Result   string    `json:"result"`
}

type TestRun struct {
	RunIdentity
	Pins   []TestPin  `json:"pins"`
	Cases  []TestCase `json:"cases"`
	Reason string     `json:"reason,omitempty"`
}

type TestExecution struct {
	RunIdentity
	Pin TestPin `json:"scope"`
	TestCase
}

type CheckRun struct {
	Report                            *TestRun  `json:"-"`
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
	Execution *TestExecution `json:"execution,omitempty"`
	Reason    string         `json:"reason,omitempty"`
	Recovery  string         `json:"recovery_action,omitempty"`
	Source    string         `json:"source"`
	Accepted  bool           `json:"accepted"`
	*Evidence
	*Reviewer
	VerdictID string `json:"verdict_id,omitempty"`
	Stage     string `json:"stage_kind,omitempty"`
	ClauseID  string `json:"clause_id,omitempty"`
	ClauseRef string `json:"clause_ref,omitempty"`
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
	// Full PRs carry model gaps that have no clause identity. These cannot
	// be satisfied by an execution or projected onto an individual row.
	if p.ClauseID == "" {
		evidence = append(evidence, p.TestEvidence...)
	}
	covered, required := len(evidence) == 0, false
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
	ambiguous := p.Tests.AmbiguousTests()
	for _, c := range p.Tests {
		if p.ClauseID != "" && c.ID != p.ClauseID {
			continue
		}
		// A clause with no declared test obligation still belongs to the
		// contract digest, but contributes neither coverage nor a gap.
		required = required || len(c.Items) != 0
		covered = covered && len(c.Gaps) == 0
		evidence = append(evidence, c.Gaps...)
		for _, item := range c.Items {
			e := TestEvidence{Source: "ci", ClauseID: c.ID, TestItem: &item}
			if ambiguous[item.Test] {
				e.Reason = "ambiguous_test"
				e.Recovery = "Declare each shared full test entry in metadata.testBindings."
			} else {
				e.Reason = p.checkCase(&e, p.Pin(c, item), current)
			}
			e.Accepted = e.Reason == ""
			if !e.Accepted && e.Recovery == "" {
				e.Recovery = "Sync the trusted test report or rerun this case on the current comparison and contract."
			}
			evidence = append(evidence, e)
			covered = covered && e.Accepted
		}
	}
	return current && !r.MissingTestResult() && (attested || required && covered), evidence
}

func (p Patch) checkCase(e *TestEvidence, pin TestPin, current bool) string {
	for i := range p.Checks {
		run := &p.Checks[i]
		if run.StatusContext || run.Report == nil {
			continue
		}
		if e.CheckRun != nil {
			e.CheckRun = nil
			return "ambiguous_run"
		}
		e.CheckRun = run
	}
	if e.CheckRun == nil {
		return "missing_execution"
	}
	r := e.Report
	if r.Reason != "" {
		return r.Reason
	}
	if !current || e.FetchedAt.IsZero() || e.Head != p.Head || e.Base != p.Base || e.SnapshotHead != p.Head || e.RunHead != p.Head {
		return "stale_patch"
	}
	if e.Status != "completed" || e.Conclusion != "success" {
		return "check_not_passed"
	}
	if r.RunID <= 0 || r.Attempt <= 0 || r.CheckID <= 0 || r.Commit == "" || r.ReportRef == "" || len(r.Environment) == 0 || r.FrozenAt.IsZero() {
		return "missing_execution"
	}
	index := slices.IndexFunc(r.Pins, func(old TestPin) bool { return old.Matches(pin) })
	if index < 0 || pin.Digest == "" || pin.Semantic == "" || pin.Model == "" {
		return "missing_or_stale_scope"
	}
	for _, test := range r.Cases {
		if test.Test != pin.Test {
			continue
		}
		if e.Execution != nil {
			e.Execution = nil
			return "ambiguous_case"
		}
		e.Execution = &TestExecution{r.RunIdentity, r.Pins[index], test}
	}
	if e.Execution == nil {
		return "case_not_run"
	}
	c := e.Execution.TestCase
	if c.CaseID == "" || c.Started.Before(r.FrozenAt) || c.Finished.Before(c.Started) {
		return "invalid_execution"
	}
	if c.Result != "pass" {
		return "case_not_passed"
	}
	return ""
}
