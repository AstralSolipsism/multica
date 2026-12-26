package main

import (
	"fmt"
	"net/http"
	"testing"
)

func TestBaselineImpactApply(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		fmt.Fprint(w, `{"results":[],"skipped":1}`)
	})
	file := writeBaselineInput(t, `{"source_revision_id":"next","basis_revision_id":"prev","actions":[{"idempotency_key":"selection"}]}`)
	out, stderr, code := executeBaseline(t, "impact-apply", baselineTestProject, "--file", file)
	if code != 0 || baselineJSON(t, out)["skipped"] != 1.0 {
		t.Fatal(out, stderr)
	}
	got := calls()
	if len(got) != 1 || got[0].Method != "POST" || got[0].Path != "/api/projects/"+baselineTestProject+"/baseline/impact-apply" || got[0].Body["source_revision_id"] != "next" {
		t.Fatal(got)
	}
}
