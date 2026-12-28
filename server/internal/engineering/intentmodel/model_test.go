package intentmodel

import (
	"encoding/json"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func activationBody(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("testdata/activation.md")
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func input(t *testing.T, md string) request {
	t.Helper()
	s := extract(md, 1)
	if len(s.Diagnostics) > 0 {
		t.Fatal(s.Diagnostics)
	}
	return request{Schema: s.Schema, Markdown: md, Scenario: s.scenario, Contract: s.Manifest, Limits: limits{30000, 20000, 1024}}
}

func evaluate(t *testing.T, req request) result {
	t.Helper()
	b, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := Evaluate(t.Context(), b)
	var r result
	if err != nil || json.Unmarshal(raw, &r) != nil {
		t.Fatal(err, string(raw))
	}
	return r
}

func unverified(t *testing.T, r result, reason string) {
	t.Helper()
	if r.Controls.Passed || r.Status != "unverified" || r.Reason != reason || r.Recovery == "" || len(r.Evaluations) > 0 {
		t.Fatalf("expected %s: %+v", reason, r)
	}
}

func localModel(t *testing.T) string {
	md, _, _ := strings.Cut(activationBody(t), "```quint")
	md = strings.Replace(md, ",\n    \"quint\":{\"max_steps\":3,\"max_samples\":200,\"seed\":1888}", "", 1)
	return md
}

func TestRejectIncompleteTrace(t *testing.T) {
	req := input(t, activationBody(t))
	req.Markdown = strings.Replace(req.Markdown, `["A","P","B"]`, `["A","P"]`, 1)
	unverified(t, evaluate(t, req), "invalid_or_changed_model")
	req = input(t, activationBody(t))
	req.Values = map[string]readings{"PAB": {0, 1, 1}, "PBA": {0, 0, 1}, "BPA": {0, 0, 1}, "APB": {0, 0}, "ABP": {0, 0, 0}, "BAP": {0, 0, 0}}
	unverified(t, evaluate(t, req), "incomplete_values")
	if os.Getenv("VDMJ_JAR") != "" {
		md := localModel(t)
		short := strings.Replace(md, "| i in set inds events]", "| i in set {1,2}]", 1)
		unverified(t, evaluate(t, input(t, short)), "incomplete_vdmj_trace")
	}
}

func TestIntentFences(t *testing.T) {
	md := activationBody(t)
	s := extract(md, 1)
	edited := strings.Replace(md, `"policy":"replay",`, "", 1)
	edited = strings.Replace(edited, `"schema":`, `"policy": "replay", "schema":`, 1)
	normalized := extract(strings.ReplaceAll(edited, "\n", "\r\n"), 1)
	if s.lines["intent-events"] != 6 || s.SpecSHA == "" || s.SpecSHA != normalized.SpecSHA || s.EventSHA == "" || s.EventSHA != normalized.EventSHA {
		t.Fatal(s.Manifest, normalized.Manifest)
	}
	for _, bad := range []string{md + md, strings.Replace(md, "vdmsl", "vdmsl example", 1), strings.Replace(md, "intent.v1", "intent.v2", 1), strings.Replace(md, "quint\n", "text\n", 1)} {
		if len(Inspect(bad, 1).Diagnostics) == 0 {
			t.Fatal("accepted invalid declaration")
		}
	}
	if got := Inspect("ordinary text", 1); len(got.Diagnostics) > 0 || got.SpecSHA != "" {
		t.Fatal(got)
	}
}

func TestUnavailableTool(t *testing.T) {
	req := input(t, activationBody(t))
	t.Setenv("VDMJ_JAR", "")
	unverified(t, evaluate(t, req), "vdmj_4.7.0_unavailable")
	req.Markdown = strings.Replace(req.Markdown, "<Old>", "<Other>", 1)
	unverified(t, evaluate(t, req), "invalid_or_changed_model")
}

func TestActivation(t *testing.T) {
	if os.Getenv("VDMJ_JAR") == "" {
		t.Skip("set VDMJ_JAR to run the pinned toolchain")
	}
	md := activationBody(t)
	req := input(t, md)
	req.Values = map[string]readings{"PAB": {0, 1, 1}, "PBA": {0, 0, 1}, "BPA": {0, 0, 1}, "APB": {0, 0, 1}, "ABP": {0, 0, 0}, "BAP": {0, 0, 0}}
	r := evaluate(t, req)
	if r.Reason != "" || len(r.Evaluations) != 12 || len(r.Comparisons) != 3 || !r.Controls.Passed || r.Controls.Mutant == nil {
		t.Fatalf("%+v", r)
	}
	if d := r.Comparisons[0]; d.TraceID != "APB" || !reflect.DeepEqual(*d.FirstDiff, difference{step{2, "P", Expectation{0}}, Expectation{1}}) {
		t.Fatal(d)
	}
	for i, want := range []string{"011", "001", "001", "000", "000", "000", "011", "001", "001", "011", "001", "001"} {
		ev := r.Evaluations[i]
		wantAccepted := true
		for j, v := range req.Values[ev.TraceID] {
			wantAccepted = wantAccepted && int(want[j]-'0') == v
		}
		if len(ev.Steps) != 3 || ev.Accepted == nil || *ev.Accepted != wantAccepted || len(ev.Counterexample) != 0 {
			t.Fatal(ev)
		}
		for j, s := range ev.Steps {
			if !slices.Equal(s.Expected, Expectation{int(want[j] - '0')}) || s.Step != j+1 || s.Event != ev.TraceID[j:j+1] {
				t.Fatal(ev)
			}
		}
	}
	mutant := r.Controls.Mutant
	diff := difference{step{3, "B", Expectation{0}}, Expectation{1}}
	if !reflect.DeepEqual(*r.Evaluations[3].FirstDiff, diff) || len(mutant.Steps) != 3 || mutant.Policy != "looseStep" || !slices.Equal(mutant.Counterexample, []string{"A", "P", "B"}) || !reflect.DeepEqual(*mutant.FirstDiff, diff) || r.Tools["looseStep"].(map[string]any)["seed"] != "0x769" {
		t.Fatal(mutant, r.Tools)
	}
	t.Log(r.Tools)
}

func TestActivationTriggers(t *testing.T) {
	apb := []string{"A", "P", "B"}
	replay := evaluation{Policy: "replay"}
	approval := evaluation{Policy: "onApproval"}
	replay.checkTrigger(apb[:2], false, true)
	approval.checkTrigger(apb[:2], false, true)
	approval.checkTrigger(apb, true, true)
	if approval.FirstDiff != nil {
		t.Fatal(approval)
	}
	// A later sample must not replace the shorter replay counterexample.
	replay.recordViolation(apb)
	if !slices.Equal(replay.Counterexample, apb[:2]) || !reflect.DeepEqual(*replay.FirstDiff, difference{step{2, "P", Expectation{0}}, Expectation{1}}) {
		t.Fatal(replay)
	}
	approval.checkTrigger(apb, false, true)
	if !slices.Equal(approval.Counterexample, apb) || !reflect.DeepEqual(*approval.FirstDiff, difference{step{3, "B", Expectation{0}}, Expectation{1}}) {
		t.Fatal(approval)
	}
}

func TestCandidateViolation(t *testing.T) {
	if os.Getenv("VDMJ_JAR") == "" {
		t.Skip("set VDMJ_JAR to run the pinned toolchain")
	}
	for name, md := range map[string]string{"local": localModel(t), "withQuint": activationBody(t)} {
		t.Run(name, func(t *testing.T) {
			// Delay activation past approval when P is second, making B trigger APB.
			const done = "<DoneA> in set elems events(1,...,i)"
			md = strings.Replace(md, done, done+" and (events(2) <> <ApproveA> or i = 3)", 1)
			r := evaluate(t, input(t, md))
			if !r.Controls.Passed || len(r.Evaluations) != 12 || (r.Controls.Mutant != nil) != (name == "withQuint") {
				t.Fatalf("%+v", r)
			}
			var violations []evaluation
			for _, ev := range r.Evaluations {
				if ev.FirstDiff != nil || len(ev.Counterexample) != 0 {
					violations = append(violations, ev)
				}
			}
			if len(violations) != 1 {
				t.Fatal(violations)
			}
			ev := violations[0]
			if ev.Policy != "onApproval" || ev.TraceID != "APB" || !slices.Equal(ev.Counterexample, []string{"A", "P", "B"}) ||
				ev.FirstDiff == nil || !reflect.DeepEqual(*ev.FirstDiff, difference{step{3, "B", Expectation{0}}, Expectation{1}}) {
				t.Fatal(ev)
			}
		})
	}
}

func TestLocalOnly(t *testing.T) {
	if os.Getenv("VDMJ_JAR") == "" {
		t.Skip("set VDMJ_JAR for real evaluation")
	}
	md := localModel(t)
	req := input(t, md)
	if r := evaluate(t, req); r.Reason != "" || len(r.Evaluations) != 12 || r.Tools["quint"] != nil {
		t.Fatalf("%+v", r)
	}
	faulty := strings.Replace(md, "elseif approved and event = <DoneA>", "elseif false", 1)
	unverified(t, evaluate(t, input(t, faulty)), "positive_control_failed")
	faulty = strings.Replace(md, "forall i in set inds events", "true or forall i in set inds events", 1)
	unverified(t, evaluate(t, input(t, faulty)), "negative_control_failed")
	req.Limits.Wall = 1
	unverified(t, evaluate(t, req), "timeout_or_cancelled")
	unverified(t, evaluate(t, input(t, strings.Replace(md, "then after = <New>", "then 42", 1))), "vdmj_parse_type_or_evaluation_failed")
}

func TestApprovalTrigger(t *testing.T) {
	if os.Getenv("VDMJ_JAR") == "" {
		t.Skip("set VDMJ_JAR to run the pinned toolchain")
	}
	// Run the same APB schedule with approval activation and the original
	// A-only invariant. A qualified P is legitimate under this policy.
	md := strings.Replace(activationBody(t), `"policy":"replay"`, `"policy":"onApproval"`, 1)
	md = strings.Replace(md, `"max_samples":200,"seed":1888`, `"max_samples":1,"seed":1897`, 1)
	md = strings.Replace(md, "active or (approved", `active or (e == "approveA" and doneA) or (approved`, 1)
	md = strings.Replace(md, "  action looseStep = move(true)", "", 1)
	r := evaluate(t, input(t, md))
	if r.Reason != "" || len(r.Evaluations) != 12 || r.Tools["step"].(map[string]any)["status"] != "ok" {
		t.Fatalf("%+v", r)
	}
}
