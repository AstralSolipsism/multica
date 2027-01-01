package releasegate

import (
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/boundaries"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
)

func TestEnforceRequiresConfiguredEvidence(t *testing.T) {
	for _, tc := range []struct{ boundary, code string }{
		{"passed", "tests_missing"},
		{"violated", "boundary_violated"},
		{"not_applicable", "boundary_missing"},
		{"passed_with_unknowns", "boundary_uncertain"},
	} {
		in := Input{Target: "done", Patches: []clauses.Patch{{ID: "1", Head: "head", Base: "base", Boundary: tc.boundary}}}
		p := Policy{ReleaseGateMode: "enforce", RequireBoundary: true, RequireTests: tc.code == "tests_missing"}
		if r := p.Evaluate(in); r.Allowed || len(r.Missing) != 1 || r.Missing[0].Code != tc.code {
			t.Errorf("expected %s, got %+v", tc.code, r)
		}
		p.RequireTests, p.RequireBoundary = false, false
		if r := p.Evaluate(in); !r.Allowed {
			t.Errorf("optional evidence blocked delivery: %+v", r)
		}
	}
}

func TestUncertainBoundaryRecovery(t *testing.T) {
	p := Policy{ReleaseGateMode: "enforce", RequireBoundary: true}
	patch := clauses.Patch{Number: 42, Head: "head", Base: "base", CheckID: "report-id", Boundary: "passed_with_unknowns"}
	for _, tc := range []struct {
		gap              boundaries.Finding
		detail, recovery string
	}{
		{boundaries.Finding{File: "api.go", Line: 3, Dependency: "shop/db", MissingBasis: "go.mod", RecoveryAction: "Include go.mod."},
			"api.go:3 (shop/db) · Missing go.mod.", "Include go.mod. Run multica issue boundary-check run <issue-id> --pr 42"},
		{boundaries.Finding{File: "api.go", MissingBasis: "source ownership"}, "api.go · Missing source ownership.", "--changed-files"},
		{boundaries.Finding{}, "report-id has incomplete coverage.", "--worktree"},
	} {
		r := p.Evaluate(Input{Target: "done", Patches: []clauses.Patch{patch}, BoundaryGaps: map[string]boundaries.Finding{patch.CheckID: tc.gap}})
		if len(r.Missing) != 1 || !strings.Contains(r.Missing[0].Detail, tc.detail) || !strings.Contains(r.Missing[0].Recovery, tc.recovery) {
			t.Errorf("gap %+v: %+v", tc.gap, r)
		}
	}
}

func TestEnforceGateRejectsStalePatch(t *testing.T) {
	p := Policy{ReleaseGateMode: "enforce", RequireReview: true, RequireQa: true, RequireTests: true, RequireBoundary: true, RequireDecisions: true}
	in := Input{Target: "qa", Patches: []clauses.Patch{{ID: "1", Head: "new", Base: "base", Boundary: "no_model"}}}
	v := clauses.Verdict{PR: "1", Latest: true, Stage: "primary_review", Outcome: "approved", Validity: "stale_patch"}
	in.Verdicts = []clauses.Verdict{v}
	if r := p.Evaluate(in); r.Allowed || len(r.Missing) != 1 || r.Missing[0].Code != "review_stale_patch" {
		t.Fatal(r)
	}
	in.Verdicts[0].Validity = "valid"
	if r := p.Evaluate(in); !r.Allowed || len(r.Missing) != 0 {
		t.Fatal(r)
	}
	in.Target = "merge"
	in.PR = "1"
	in.Expected = Patch{Head: "new", Base: "another"}
	if r := p.Evaluate(in); r.Allowed || r.Missing[0].Code != "stale_patch" {
		t.Fatal(r)
	}
	in.Expected.Base = "base"
	in.Verdicts[0].Stage = "admission"
	in.Verdicts[0].Outcome = "exempted"
	in.Verdicts[0].Summary = "Documentation only"
	if r := p.Evaluate(in); !r.Allowed {
		t.Fatal(r)
	}
	in.OpenQuestion = true
	if r := p.Evaluate(in); r.Allowed || r.Missing[0].Code != "open_question" {
		t.Fatal(r)
	}
	in.OpenQuestion = false
	in.Verdicts[0].Validity = "stale_contract"
	if r := p.Evaluate(in); r.Allowed {
		t.Fatal("stale exemption accepted")
	}
}

func TestQARechecksStayScopedToRequestAndPR(t *testing.T) {
	p := Policy{ReleaseGateMode: "enforce"}
	in := Input{Target: "merge", PR: "a", Expected: Patch{Head: "head", Base: "base"},
		Patches: []clauses.Patch{{ID: "a", Head: "head", Base: "base"}, {ID: "b", Head: "head", Base: "base"}},
		Verdicts: []clauses.Verdict{
			{PR: "a", Stage: "qa", Latest: true, Outcome: "approved", Validity: "valid", RecheckID: "first"},
			{PR: "a", Stage: "qa", Latest: true, Outcome: "blocked", Validity: "valid", RecheckID: "second"},
			{PR: "b", Stage: "qa", Latest: true, Outcome: "blocked", Validity: "valid", RecheckID: "other"},
		}}
	check := func(allowed bool, id string) {
		t.Helper()
		r := p.Evaluate(in)
		if r.Allowed != allowed || id == "" && len(r.Missing) != 0 || id != "" && (len(r.Missing) != 1 || r.Missing[0].Code != "qa_recheck_required" || !strings.Contains(r.Missing[0].Recovery, "--recheck-of "+id)) {
			t.Fatal(r)
		}
	}
	check(false, "second")
	p.ReleaseGateMode = "warn"
	check(true, "second")
	p.ReleaseGateMode = "off"
	check(true, "")
	p.ReleaseGateMode = "enforce"
	in.Verdicts[1].Outcome = "approved"
	check(true, "")
	in.Verdicts[0].Validity = "stale_contract"
	check(false, "first")
	in.Verdicts[0].Validity = "valid"
	in.Verdicts[0].Evidence = []clauses.Evidence{{TestPassed: true, Unavailable: true}}
	check(false, "first")
}
