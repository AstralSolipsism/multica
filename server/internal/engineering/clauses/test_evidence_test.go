package clauses

import (
	"slices"
	"testing"
	"time"
)

func TestPatchEvidenceCoverage(t *testing.T) {
	scope := TestScope{
		{ID: "returns", Project: "target", Version: "v1", Semantic: "s", Items: []TestItem{{"api", "suite.go::TestWindow", "model"}}},
		{ID: "orders", Project: "target", Version: "v1", Semantic: "s", Items: []TestItem{{"worker", "suite.go::TestOrder", "model"}}},
	}
	now := time.Now()
	run := CheckRun{Head: "h", Base: "b", SnapshotHead: "h", RunHead: "h", FetchedAt: now, Name: "suite.go::TestWindow", Status: "completed", Conclusion: "success"}
	p := Patch{Workspace: "ws", Project: "project", Issue: "issue", Kind: "github", ID: "pr", Head: "h", Base: "b", Digest: "contract", Tests: scope, Checks: []CheckRun{run}}
	var reviews PatchReviews
	if ok, e := reviews.TestsPassed(p, true); ok || e[0].Accepted || e[0].Reason != "missing_execution" {
		t.Fatal("name alone", e)
	}
	p.Checks[0].Report = &TestRun{Reason: "contents_read_unavailable"}
	if ok, e := reviews.TestsPassed(p, true); ok || e[0].Reason != "contents_read_unavailable" {
		t.Fatal("missing installation permission", e)
	}
	report := &TestRun{RunIdentity: RunIdentity{1, 1, 2, "commit", map[string]string{"go": "1.27"}, "artifact", now.Add(-time.Second)}}
	p.Checks[0].Report = report
	for _, c := range scope {
		report.Pins = append(report.Pins, p.Pin(c, c.Items[0]))
	}
	one := TestCase{run.Name, "shop::TestWindow", now, now, "pass"}
	report.Cases = []TestCase{one}
	if ok, e := reviews.TestsPassed(p, true); ok || !e[0].Accepted || e[1].Reason != "case_not_run" {
		t.Fatal(e)
	}
	p.ClauseID = "returns"
	scope[0].Version = "v2"
	if ok, e := reviews.TestsPassed(p, true); !ok || e[0].Execution.Pin.Version != "v1" {
		t.Fatal("formatting", e)
	}
	p.ClauseID = ""
	report.Cases = append(report.Cases, TestCase{scope[1].Items[0].Test, "shop::TestOrder", now, now, "pass"})
	if ok, e := reviews.TestsPassed(p, true); !ok {
		t.Fatal(e)
	}
	for name, mutate := range map[string]func(*Patch){
		"same head new base": func(q *Patch) { q.Base = "new"; q.Checks[0].Base = q.Base },
		"contract":           func(q *Patch) { q.Digest = "other" },
		"semantic":           func(q *Patch) { q.Tests[0].Semantic = "changed" },
		"model":              func(q *Patch) { q.Tests[0].Items[0].Model = "new" },
		"issue":              func(q *Patch) { q.Issue = "other" },
		"old snapshot":       func(q *Patch) { q.Checks[0].SnapshotHead = "old" },
		"old check":          func(q *Patch) { q.Checks[0].RunHead = "old" },
		"context":            func(q *Patch) { q.Checks[0].StatusContext = true },
		"failure":            func(q *Patch) { q.Checks[0].Conclusion = "failure" },
		"pending":            func(q *Patch) { q.Checks[0].Status = "queued" },
		"skip":               func(q *Patch) { q.Checks[0].Report.Cases[0].Result = "skip" },
		"late pin":           func(q *Patch) { q.Checks[0].Report.FrozenAt = now.Add(time.Second) },
		"duplicate case":     func(q *Patch) { q.Checks[0].Report.Cases = append(q.Checks[0].Report.Cases, one) },
		"ambiguous mapping":  func(q *Patch) { q.Tests[1].Items[0].Test = one.Test },
	} {
		q := p
		q.Tests = slices.Clone(scope)
		for i := range q.Tests {
			q.Tests[i].Items = slices.Clone(scope[i].Items)
		}
		copyRun := *report
		copyRun.Cases = slices.Clone(report.Cases)
		q.Checks = []CheckRun{p.Checks[0]}
		q.Checks[0].Report = &copyRun
		mutate(&q)
		if ok, e := reviews.TestsPassed(q, true); ok || e[0].Accepted || e[0].Recovery == "" {
			t.Error(name, e)
		}
	}
}

func TestJobCoverage(t *testing.T) {
	now := time.Now()
	scope := TestClause{ID: "clause", Version: "v", Semantic: "s", Items: []TestItem{{"a", "pkg/A", "m"}, {"b", "other/B", "m"}}}
	p := Patch{Head: "h", Base: "b", Digest: "d", Tests: TestScope{scope}}
	jobs := map[string][]string{"linux": {"pkg/"}, "mac": {"pkg/"}, "other": {"other/"}}
	job := func(name string, id, attempt int64, index int) CheckRun {
		item := scope.Items[index]
		return CheckRun{Name: name, Status: "completed", Conclusion: "success", Head: "h", Base: "b", SnapshotHead: "h", RunHead: "h", FetchedAt: now,
			Report: &TestRun{Jobs: jobs, RunIdentity: RunIdentity{1, attempt, id, "merge", map[string]string{"target": name}, "ref", now.Add(-time.Second)}, Pins: []TestPin{p.Pin(scope, item)}, Cases: []TestCase{{item.Test, item.Test, now, now, "pass"}}}}
	}
	linux, mac, other := job("linux", 1, 1, 0), job("mac", 2, 1, 0), job("other", 3, 1, 1)
	check := func(reason string, runs ...CheckRun) {
		t.Helper()
		p.Checks = runs
		ok, e := (PatchReviews{}).TestsPassed(p, true)
		if ok != (reason == "") || len(e) != 3 || !e[2].Accepted || e[0].Reason != reason || !e[1].Accepted {
			t.Fatalf("%s: %+v", reason, e)
		}
	}
	check("", linux, mac, other, linux)
	check("missing_execution", mac, other)
	retry := job("linux", 4, 2, 0)
	retry.Report.Cases = nil
	check("case_not_run", retry, mac, linux, other)
	retry.Status = "queued"
	check("check_not_passed", linux, mac, retry, other)
	conflict := job("linux", 5, 1, 0)
	conflict.Report.Cases[0].Result = "skip"
	check("ambiguous_run", linux, mac, other, conflict)
	check("", linux, conflict, mac, other, job("linux", 6, 2, 0))
}
