package followup

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/traceability"
)

func TestIdempotentApplyAndAgentScope(t *testing.T) {
	p := traceability.NewImpactPreview("rules", 1, 2, "next")
	p.Changes = []traceability.SemanticChange{{ClauseID: "clause", Operation: "modified", Edit: "contract_change"}}
	p.InFlight = []traceability.ImpactIssue{{ID: "review", Category: "started", Links: []traceability.ImpactLink{
		{ClauseID: "clause", BindingID: "a"}, {ClauseID: "clause", BindingID: "b"},
	}}, {ID: "outside", Category: "unstarted", Links: []traceability.ImpactLink{{ClauseID: "clause", BindingID: "c"}}}}
	scope := map[string]*Scope{"clause": {Bindings: map[string]bool{"a": true, "b": true}}}
	first := Candidates(p, scope)
	if len(first) != 1 || first[0].Kind != Notify {
		t.Fatal(first)
	}
	p.InFlight[0].Links = p.InFlight[0].Links[1:]
	if next := Candidates(p, scope); len(next) != 1 || first[0].Key != next[0].Key {
		t.Fatal(next)
	}
	p.Changes[0].Edit = "editorial"
	if len(Candidates(p, scope)) != 0 {
		t.Fatal("editorial action")
	}
}

func TestCandidatesOrderSharedIssuesBeforeGaps(t *testing.T) {
	p := traceability.NewImpactPreview("rules", 1, 3, "next")
	p.Changes = []traceability.SemanticChange{{ClauseID: "rule", Operation: "modified", Edit: "contract_change"}}
	p.InFlight = []traceability.ImpactIssue{
		{ID: "b", Category: "started", Links: []traceability.ImpactLink{{ClauseID: "rule", BindingID: "1"}}},
		{ID: "a", Category: "unstarted", Links: []traceability.ImpactLink{{ClauseID: "rule", BindingID: "3"}, {ClauseID: "rule", BindingID: "2"}}},
	}
	actions := Candidates(p, map[string]*Scope{"rule": {Bindings: map[string]bool{"1": true, "2": true, "3": true}, Components: []string{"app"}}})
	if len(actions) != 4 || actions[0].BindingID != "2" || actions[1].BindingID != "3" || actions[2].BindingID != "1" || actions[3].Kind != Create {
		t.Fatal(actions)
	}
}
