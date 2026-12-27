package clauses

import (
	"testing"
	"time"
)

func TestPatchEvidenceCoverage(t *testing.T) {
	scope := TestScope{
		{ID: "returns", Items: []TestItem{{Component: "api", Test: "suite.go::TestWindow"}}},
		{ID: "orders", Items: []TestItem{{Component: "worker", Test: "suite.go::TestOrder"}}},
	}
	run := CheckRun{Head: "h", Base: "b", SnapshotHead: "h", RunHead: "h", FetchedAt: time.Now(), Name: "suite.go::TestWindow", Status: "completed", Conclusion: "success"}
	patch := Patch{ID: "pr", Head: "h", Base: "b", Tests: scope, Checks: []CheckRun{run}}
	var r PatchReviews
	if ok, items := r.TestsPassed(patch, true); ok || len(items) != 1 || !items[0].Accepted {
		t.Fatal(items)
	}
	patch.ClauseID = "returns"
	if ok, _ := r.TestsPassed(patch, true); !ok {
		t.Fatal("clause should have coverage")
	}
	patch.ClauseID = ""
	second := run
	second.Name = "suite.go::TestOrder"
	patch.Checks = append(patch.Checks, second)
	if ok, _ := r.TestsPassed(patch, true); !ok {
		t.Fatal("complete coverage")
	}
	for name, mutate := range map[string]func(*CheckRun){
		"old snapshot": func(c *CheckRun) { c.SnapshotHead = "old" },
		"old check":    func(c *CheckRun) { c.RunHead = "old" },
		"retarget":     func(c *CheckRun) { c.Base = "old" },
		"context":      func(c *CheckRun) { c.StatusContext = true },
		"suffix":       func(c *CheckRun) { c.Name = "TestWindow" },
		"failure":      func(c *CheckRun) { c.Conclusion = "failure" },
		"skipped":      func(c *CheckRun) { c.Conclusion = "skipped" },
		"pending":      func(c *CheckRun) { c.Status = "queued" },
	} {
		c := run
		mutate(&c)
		patch.Checks[0] = c
		if ok, _ := r.TestsPassed(patch, true); ok {
			t.Error(name)
		}
	}
	patch.Checks = []CheckRun{run, run, second}
	if ok, _ := r.TestsPassed(patch, true); ok {
		t.Fatal("duplicate run name")
	}
	patch.Checks = []CheckRun{run, second}
	scope[1].Items[0].Test = run.Name
	if ok, _ := r.TestsPassed(patch, true); ok {
		t.Fatal("ambiguous mapping")
	}
}
