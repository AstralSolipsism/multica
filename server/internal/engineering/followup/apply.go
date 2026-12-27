// Package followup selects side effects from an authorized, saved comparison.
package followup

import (
	"cmp"
	"crypto/sha256"
	"fmt"
	"slices"

	"github.com/multica-ai/multica/server/internal/engineering/traceability"
)

const (
	Rebind = "rebind_unstarted"
	Notify = "notify_in_flight"
	Create = "create_gap_issue"
)

// An approval can cover a subset of existing bindings or new issues.
// Components are direct clause references with a declared implementation.
type Scope struct {
	// The revision that introduced this clause's target semantics can
	// precede the comparison endpoint, even on a multi-clause page.
	SourceRevisionID string
	Bindings         map[string]bool
	Components       []string
}

type Action struct {
	Key            string `json:"idempotency_key"`
	Kind           string `json:"action_kind"`
	ClauseID       string `json:"clause_id"`
	Ref            string `json:"ref"`
	IssueID        string `json:"issue_id,omitempty"`
	BindingID      string `json:"binding_id,omitempty"`
	Component      string `json:"component,omitempty"`
	Title          string `json:"title,omitempty"`
	NoThread       bool   `json:"no_thread,omitempty"`
	PreviousTarget string `json:"-"`
}

// A reminder belongs to an issue even if it has several relations. Rebinding
// instead addresses one exact relation. Editable titles never affect identity.
func Candidates(p *traceability.ImpactPreviewResult, scopes map[string]*Scope) []Action {
	var actions []Action
	if p.SourceRevisionID == "" {
		return actions
	}
	seen := map[string]bool{}
	add := func(c traceability.SemanticChange, a Action, target string) {
		source := cmp.Or(scopes[c.ClauseID].SourceRevisionID, p.SourceRevisionID)
		a.Key = fmt.Sprintf("%x", sha256.Sum256([]byte(source+":"+c.ClauseID+":"+a.Kind+":"+target)))
		if !seen[a.Key] {
			a.Ref, a.ClauseID = c.Ref, c.ClauseID
			actions = append(actions, a)
			seen[a.Key] = true
		}
	}
	changes := map[string]traceability.SemanticChange{}
	for _, c := range p.Changes {
		if scopes[c.ClauseID] != nil && c.Edit == "contract_change" && c.Operation == "modified" {
			changes[c.ClauseID] = c
		}
	}
	for _, issue := range p.InFlight {
		for _, link := range issue.Links {
			c, ok := changes[link.ClauseID]
			if !ok || !scopes[link.ClauseID].Bindings[link.BindingID] {
				continue
			}
			a := Action{IssueID: issue.ID, BindingID: link.BindingID, PreviousTarget: link.TargetID}
			switch issue.Category {
			case "unstarted":
				a.Kind = Rebind
				add(c, a, link.BindingID)
			case "started":
				a.Kind = Notify
				add(c, a, issue.ID)
			}
		}
	}
	// Separate projects can share issues. Always take their locks in the
	// same order, before allocating numbers for new issues.
	slices.SortFunc(actions, func(a, b Action) int {
		return cmp.Or(cmp.Compare(a.IssueID, b.IssueID), cmp.Compare(a.BindingID, b.BindingID))
	})
	for _, c := range p.Changes {
		if _, ok := changes[c.ClauseID]; ok {
			for _, component := range scopes[c.ClauseID].Components {
				add(c, Action{Kind: Create, Component: component}, component)
			}
		}
	}
	return actions
}
