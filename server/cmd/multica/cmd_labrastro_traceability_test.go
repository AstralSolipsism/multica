package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func TestBaselineTraceability(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		fmt.Fprint(w, `{"items":[{"clause_key":"BR-4","current_applicability":"needs_confirmation",
        "historical_verifications":[{"issue_id":"task","pull_request_id":"pr","stage_kind":"qa","revision_number":1,"created_at":"2026-01-01T10:00:00Z"}],
        "bindings":[{"patches":[{"number":12,"test_evidence":[{"source":"ci","accepted":true,"test":"orders.go::TestWindow"}]}],"target_project_id":"project","issue_identifier":"APP-4","relation_kind":"changes","historical":true,"basis":{"revision_number":1},"target":{"revision_number":2},"page_slug":"rules","section_anchor":"BR-4"}],
        "revision_sources":[{"issue_identifier":"APP-8","revision_number":3,"page_slug":"rules"}]}],"restricted_cross_project_count":1}`)
	})
	out, stderr, code := executeBaseline(t, "traceability", baselineTestProject, "--clause", "BR-4", "--component", "app.orders", "--state", "needs_confirmation")
	if code != 0 {
		t.Fatal(stderr)
	}
	for _, want := range []string{"ci accepted=true test=orders.go::TestWindow", "clause_binding APP-4", "changes [historical] basis=v1 target=v2", "--section 'BR-4' --revision 2", "revision_source APP-8 rules v3", "historical_verification v1 issue=task PR=pr qa", "1 restricted"} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in %s", want, out)
		}
	}
	got := calls()
	if len(got) != 1 || !strings.HasSuffix(got[0].Path, "/baseline/traceability") || got[0].Query.Encode() != "clause=BR-4&component=app.orders&state=needs_confirmation" {
		t.Fatal(got)
	}
	out, stderr, code = executeBaseline(t, "traceability", baselineTestProject, "--issue", baselineTestIssueID, "--output", "json")
	got = calls()
	if code != 0 || len(got) != 2 || got[1].Query.Get("issue") != baselineTestIssueID || !json.Valid([]byte(out)) || !strings.Contains(out, "historical_verifications") {
		t.Fatal(got, out, stderr)
	}
}
