package intentmodel

import (
	"os"
	"slices"
	"strings"
	"testing"
)

func refund(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("testdata/refund.md")
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestSpecificationManifest(t *testing.T) {
	md := refund(t)
	if got := Inspect(md, 1); got.Schema != V2 || len(got.Diagnostics) > 0 {
		t.Fatal(got)
	}
	for _, bad := range []string{md + md, strings.Replace(md, "decisions", "f(x)", 1), strings.Replace(md, `"lower","extra"`, `"missing"`, 1), strings.Replace(md, `"args":`, `"expected":1,"args":`, 1)} {
		if got := Inspect(bad, 1); got.Schema != "" || len(got.Diagnostics) == 0 {
			t.Fatal(got)
		}
	}
}

func TestWikiSpecification(t *testing.T) {
	md := refund(t)
	if os.Getenv("VDMJ_JAR") == "" {
		t.Skip("requires the pinned VDMJ tool")
	}
	req := input(t, md)
	req.Values = map[string]readings{"at-limit": {1}, "over-limit": {1}, "split": {1, 1}}
	r := evaluate(t, req)
	if !r.Controls.Passed || !*r.Evaluations[0].Accepted || *r.Evaluations[1].Accepted || !*r.Evaluations[2].Accepted {
		t.Fatalf("%+v", r)
	}
	t.Log(r.Tools)
	stricter := strings.NewReplacer("total <= s(1)", "total * 10 <= s(1) * 9", `"trace_id":"at-limit","values":[1]`, `"trace_id":"split","values":[1,0]`).Replace(md)
	next := input(t, stricter)
	next.Values = req.Values
	r = evaluate(t, next)
	if !r.Controls.Passed || *r.Evaluations[0].Accepted || *r.Evaluations[2].Accepted || !slices.Equal(r.Evaluations[2].Steps[0].Expected, Expectation{1}) || !slices.Equal(r.Evaluations[2].Steps[1].Expected, Expectation{0}) {
		t.Fatalf("%+v", r)
	}
	t.Log(r.Tools)
}

func TestSpecSampling(t *testing.T) {
	if os.Getenv("VDMJ_JAR") == "" {
		t.Skip("requires the pinned model tools")
	}
	md := strings.NewReplacer(`"fixture":`, `"quint":{"max_steps":1,"max_samples":1,"seed":3},"fixture":`, `"accept":"legal"`, `"accept":"legal","action":"requestRefund","invariant":"withinLimit"`).Replace(refund(t))
	md += "\n```quint\n" + `module intent {
 var lastEvent: str
 var value: int
 var active: int
 action init = all { lastEvent' = "start", value' = 0, active' = 0 }
 action requestRefund = all { lastEvent' = "over", value' = 1, active' = 1 }
 val withinLimit = value == 0
}` + "\n```"
	r := evaluate(t, input(t, md))
	if !r.Controls.Passed || !slices.Equal(r.Evaluations[1].Counterexample, []string{"over"}) {
		t.Fatalf("%+v", r)
	}
}

func TestSpecAlternatives(t *testing.T) {
	if os.Getenv("VDMJ_JAR") == "" {
		t.Skip("requires the pinned VDMJ tool")
	}
	md := strings.NewReplacer(`"derive":"decisions"`, `"derive":"choices"`, "end Refund", `;
 choices: State * seq of Event -> seq of seq of int
 choices(s,es) == if len es=2 then [[1,0],[0,1]] else decisions(s,es)
end Refund`).Replace(refund(t))
	req := input(t, md)
	req.Values = map[string]readings{"at-limit": {1}, "over-limit": {0}, "split": {0, 1}}
	r := evaluate(t, req)
	if !r.Controls.Passed || *r.Evaluations[2].Accepted || r.Evaluations[2].FirstDiff != nil || !slices.Equal(r.Evaluations[2].Steps[0].Expected, Expectation{0, 1}) {
		t.Fatal(r)
	}
	req = input(t, strings.Replace(md, "[[1,0],[0,1]]", "[[1],[]]", 1))
	r = evaluate(t, req)
	if !r.Controls.Passed || r.Evaluations[2].Reason != "undecided" || r.Evaluations[2].Accepted != nil {
		t.Fatal(r)
	}
	for _, choices := range []string{"[[0],[1]]", "[[0,0],[1]]"} {
		req := input(t, strings.Replace(md, "[[1,0],[0,1]]", choices, 1))
		unverified(t, evaluate(t, req), "inconsistent_predicate")
	}
}
