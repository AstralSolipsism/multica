package traceability

import (
	"slices"

	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
)

// A preview is a projection of a pair of snapshots. Only a saved target
// carries a source revision ID. A lookup describes an existing selection.
type ImpactPreviewResult struct {
	Page             string              `json:"page_slug"`
	From             int32               `json:"from_revision"`
	To               int32               `json:"to_revision"`
	SourceRevisionID string              `json:"source_revision_id,omitempty"`
	Changes          []SemanticChange    `json:"semantic_changes"`
	Paths            [][]string          `json:"paths"`
	InFlight         []ImpactIssue       `json:"in_flight_issues"`
	Historical       []ImpactIssue       `json:"historical_issues"`
	Implementations  []Implementation    `json:"existing_implementations"`
	Tests            []VerificationEntry `json:"verification_entries"`
	Uncertainties    Uncertainties       `json:"uncertainties"`
	Outcome          string              `json:"outcome"`
}

type SemanticChange struct {
	Kind      string                 `json:"kind"`
	Ref       string                 `json:"ref"`
	Operation string                 `json:"operation"`
	Edit      string                 `json:"edit_kind,omitempty"`
	Reason    string                 `json:"reason,omitempty"`
	ClauseID  string                 `json:"clause_id,omitempty"`
	Lineage   []string               `json:"lineage,omitempty"`
	Element   *c4.Change[c4.Element] `json:"element,omitempty"`
	Edge      *c4.Change[c4.Edge]    `json:"edge,omitempty"`
}

type ImpactIssue struct {
	ID         string       `json:"issue_id"`
	Identifier string       `json:"identifier"`
	Title      string       `json:"title"`
	Status     string       `json:"status"`
	Category   string       `json:"status_category"`
	Links      []ImpactLink `json:"links"`
}

type ImpactLink struct {
	Path          []string        `json:"path"`
	Origin        string          `json:"origin"`
	ClauseID      string          `json:"clause_id,omitempty"`
	BindingID     string          `json:"binding_id,omitempty"`
	Relation      string          `json:"relation_kind,omitempty"`
	Basis         int32           `json:"basis_revision,omitempty"`
	Target        int32           `json:"target_revision,omitempty"`
	TargetID      string          `json:"target_clause_version_id,omitempty"`
	Applicability State           `json:"current_applicability,omitempty"`
	Patches       []clauses.Patch `json:"patches,omitempty"`
}

type Implementation struct {
	c4.Component
	Path []string `json:"path"`
}

type VerificationEntry struct {
	FQN   string   `json:"component_fqn"`
	Entry string   `json:"entry"`
	Path  []string `json:"path"`
}

type Uncertainties struct {
	Restricted   int      `json:"restricted_cross_project_count"`
	Truncated    bool     `json:"pagination_truncated"`
	Unmapped     []string `json:"unmapped_paths"`
	Unregistered []string `json:"unregistered"`
}

func NewImpactPreview(page string, from, to int32, revision string) *ImpactPreviewResult {
	return &ImpactPreviewResult{
		Page: page, From: from, To: to, SourceRevisionID: revision,
		Changes: []SemanticChange{}, Paths: [][]string{}, InFlight: []ImpactIssue{}, Historical: []ImpactIssue{},
		Implementations: []Implementation{}, Tests: []VerificationEntry{},
		Uncertainties: Uncertainties{Unmapped: []string{}, Unregistered: []string{}},
	}
}

// An empty result alone says nothing about coverage. Only a comparison
// without any contract changes provides positive evidence of no impact.
func (p *ImpactPreviewResult) Classify() {
	u := p.Uncertainties
	switch {
	case u.Restricted > 0 || u.Truncated || len(u.Unmapped) > 0:
		p.Outcome = "insufficient_coverage"
	case !slices.ContainsFunc(p.Changes, SemanticChange.Propagates):
		p.Outcome = "confirmed_no_impact"
	case len(p.Paths)+len(p.InFlight)+len(p.Historical)+len(p.Implementations) == 0:
		p.Outcome = "no_links_found"
	default:
		p.Outcome = "affected"
	}
}

func (c SemanticChange) Propagates() bool {
	return c.Operation == "inspect" || c.Edit == "contract_change"
}

type ImpactSelection struct {
	Section   string `json:"section,omitempty"`
	Clause    string `json:"clause_id,omitempty"`
	Component string `json:"component_fqn,omitempty"`
	Source    string `json:"edge_source,omitempty"`
	Target    string `json:"edge_target,omitempty"`
}

type ClauseSnapshot struct {
	clauses.Section
	ID, Semantic, Edit, BasisHash string
	Lineage                       []string
}

func (s ClauseSnapshot) identity() string {
	if s.ID != "" {
		return s.ID
	}
	return s.Key
}

func (p *ImpactPreviewResult) CompareSections(before, after []ClauseSnapshot, scope ImpactSelection, hint string, lookup bool) bool {
	if scope.Component != "" || scope.Source != "" {
		return false
	}
	old := map[string]ClauseSnapshot{}
	for _, s := range before {
		old[s.identity()] = s
	}
	found := false
	add := func(a, b ClauseSnapshot) {
		s := b
		if b.Key == "" {
			s = a
		}
		if scope.Clause != "" && scope.Clause != s.ID && scope.Clause != s.Key && scope.Clause != a.Key {
			return
		}
		if scope.Section != "" && scope.Section != s.Anchor && scope.Section != s.Title && scope.Section != a.Anchor && scope.Section != a.Title {
			return
		}
		found = true
		change := SemanticChange{Kind: "section", Ref: s.Anchor, ClauseID: s.ID, Edit: "contract_change", Lineage: a.Lineage}
		switch {
		case lookup:
			change.Operation, change.Edit = "inspect", ""
		case a.Key == "":
			change.Operation = "added"
		case b.Key == "":
			change.Operation = "removed"
			if len(change.Lineage) == 0 {
				change.Lineage = []string{"deleted"}
			}
		case a.Hash == b.Hash && a.Key == b.Key:
			return
		default:
			change.Operation = "modified"
			if a.Semantic != "" && b.Semantic != "" {
				if a.Semantic == b.Semantic {
					change.Edit = b.Edit
					if p.From > p.To {
						change.Edit = a.Edit
					}
				}
			} else {
				change.Edit = b.Section.EditKind(a.Section, a.BasisHash, hint, false)
			}
			if change.Edit == "contract_change" {
				change.Reason = "clause_equivalence_unproven"
			}
			if a.Title != b.Title && len(change.Lineage) == 0 {
				change.Lineage = []string{"renamed"}
			}
		}
		p.Changes = append(p.Changes, change)
	}
	for _, s := range after {
		add(old[s.identity()], s)
		delete(old, s.identity())
	}
	for _, s := range before {
		if _, ok := old[s.identity()]; ok {
			add(s, ClauseSnapshot{})
		}
	}
	return found
}

func operation[T any](change c4.Change[T], lookup bool) (string, string) {
	switch {
	case lookup:
		return "inspect", ""
	case change.Before == nil:
		return "added", "contract_change"
	case change.After == nil:
		return "removed", "contract_change"
	default:
		return "modified", "contract_change"
	}
}

func (p *ImpactPreviewResult) CompareModel(before, after c4.C4CanvasModel, scope ImpactSelection, lookup bool) bool {
	if scope.Clause != "" || scope.Section != "" {
		return false
	}
	if lookup {
		before = c4.C4CanvasModel{}
	}
	diff := c4.Diff(before, after)
	found := false
	for _, change := range diff.Elements {
		e := change.After
		if e == nil {
			e = change.Before
		}
		if scope.Source != "" || scope.Component != "" && e.ID != scope.Component {
			continue
		}
		found = true
		op, edit := operation(change, lookup)
		p.Changes = append(p.Changes, SemanticChange{Kind: "component", Ref: e.ID, Operation: op, Edit: edit, Element: &change})
	}
	for _, change := range diff.Edges {
		e := change.After
		if e == nil {
			e = change.Before
		}
		if scope.Source != "" && !e.ProjectsTo(scope.Source, scope.Target) ||
			scope.Component != "" && (lookup || e.Source != scope.Component && e.Target != scope.Component) {
			continue
		}
		found = true
		op, edit := operation(change, lookup)
		p.Changes = append(p.Changes, SemanticChange{Kind: "edge", Ref: e.Source + " → " + e.Target, Operation: op, Edit: edit, Edge: &change})
	}
	// An unchanged selection has no diff entries. It must still exist at
	// either endpoint before the preview can confirm it was unaffected.
	if !found && !lookup {
		if scope.Component != "" {
			return slices.ContainsFunc(after.Elements, func(e c4.Element) bool { return e.ID == scope.Component })
		}
		if scope.Source != "" {
			return slices.ContainsFunc(after.Edges, func(e c4.Edge) bool { return e.ProjectsTo(scope.Source, scope.Target) })
		}
	}
	return found
}

func WikiRef(page, section string) string {
	if section == "" {
		return page
	}
	return page + "#" + section
}

// Keep a concrete path for each caller, including the intermediate anchor
// for second-hop references. The index owns traversal and deduplication.
func (p *ImpactPreviewResult) Callers(idx *engineering.WikiIndex, page, section string, via []string) {
	nodes, truncated := idx.ImpactPage(page, section, 2)
	p.Uncertainties.Truncated = p.Uncertainties.Truncated || truncated
	for _, node := range nodes {
		path := append(slices.Clip(via), WikiRef(page, section))
		if node.Depth == 2 {
			path = append(path, WikiRef(node.Via, node.ViaSection))
		}
		path = append(path, WikiRef(node.Slug, node.Section))
		p.Paths = append(p.Paths, path)
	}
}

func (p *ImpactPreviewResult) AddImplementation(c c4.Component, path []string) {
	p.Implementations = append(p.Implementations, Implementation{c, path})
	if len(c.Paths) == 0 {
		p.Uncertainties.Unmapped = append(p.Uncertainties.Unmapped, c.PageSlug+"#"+c.FQN)
	}
	for _, entry := range c.Tests {
		p.Tests = append(p.Tests, VerificationEntry{c.FQN, entry, path})
	}
}
