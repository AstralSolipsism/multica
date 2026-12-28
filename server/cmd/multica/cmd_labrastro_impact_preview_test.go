package main

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func TestBaselineImpactPreview(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		fmt.Fprint(w, `{"page_slug":"rules","outcome":"insufficient_coverage","uncertainties":{"restricted_cross_project_count":2,"pagination_truncated":true},"paths":[["rules#BR-4","tests#Limits"]]}`)
	})
	file := writeBaselineInput(t, "## [BR-4] Draft")
	out, stderr, code := executeBaseline(t, "impact-preview", baselineTestProject, "--page", "rules", "--base", "3", "--content-file", file)
	if code != 0 || !strings.Contains(out, "restricted_cross_project_count 2") || !strings.Contains(out, "pagination_truncated") || !strings.Contains(out, "rules#BR-4 → tests#Limits") {
		t.Fatal(out, stderr)
	}
	out, stderr, code = executeBaseline(t, "impact-preview", baselineTestProject, "--page", "rules", "--from", "1", "--to", "3", "--clause", "BR-4", "--output", "json")
	if code != 0 || baselineJSON(t, out)["outcome"] != "insufficient_coverage" {
		t.Fatal(out, stderr)
	}
	_, stderr, code = executeBaseline(t, "impact-preview", baselineTestProject, "--page", "map", "--to", "2", "--edge-source", "web", "--edge-target", "app")
	if code != 0 {
		t.Fatal(stderr)
	}
	if _, _, code = executeBaseline(t, "impact-preview", baselineTestProject, "--page", "map", "--to", "2"); code != 2 {
		t.Fatal("unscoped --to must require --from")
	}
	got := calls()
	if len(got) != 3 || got[0].Method != "POST" || got[0].Path != "/api/projects/"+baselineTestProject+"/baseline/impact-preview" ||
		got[2].Body["to_revision"] != 2.0 || got[2].Body["from_revision"] != nil || got[2].Body["edge_target"] != "app" ||
		got[0].Body["draft_markdown"] != "## [BR-4] Draft" || got[1].Body["clause_id"] != "BR-4" || got[1].Body["from_revision"] != 1.0 {
		t.Fatal(got)
	}
}

func TestBaselineImpactProposalScope(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		fmt.Fprint(w, `{"page_slug":"rules","approvals":[{"applies_to_scope":{"issue_ids":["a","c"],"required_issue_ids":["c"]},"issue_identifiers":["EX-1","EX-3"],"activation_progress":{"can_activate":false,"recovery_action":"bind_changes"}}]}`)
	})
	out, stderr, code := executeBaseline(t, "impact-preview", baselineTestProject, "--page", "rules", "--proposal", "p", "--scope", `{"kind":"bound_issues","issue_ids":["a","c"],"required_issue_ids":["c"]}`)
	if code != 0 || !strings.Contains(out, "EX-1 · eligible only") || !strings.Contains(out, "EX-3 · required · no change") || !strings.Contains(out, "bind_changes") {
		t.Fatal(out, stderr)
	}
	body := calls()[0].Body
	if body["proposal_id"] != "p" || body["applies_to_scope"].(map[string]any)["required_issue_ids"].([]any)[0] != "c" {
		t.Fatal(body)
	}
}
