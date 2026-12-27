package releasegate

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/traceability"
)

func TestEnforceGateRejectsStalePatch(t *testing.T) {
	p := Policy{ReleaseGateMode: "enforce", RequireReview: true, RequireQa: true, RequireTests: true, RequireBoundary: true, RequireDecisions: true}
	in := Input{Target: "qa", Patches: []traceability.Patch{{ID: "1", Head: "new", Base: "base", Boundary: "no_model"}}}
	v := traceability.Verdict{PR: "1", Latest: true, Stage: "primary_review", Outcome: "approved", Validity: "stale_patch"}
	in.Verdicts = []traceability.Verdict{v}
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
