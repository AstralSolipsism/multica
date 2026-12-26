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
