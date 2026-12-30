package c4

import (
	"encoding/json"
	"errors"
	"path"
	"slices"
	"strings"
)

var (
	ErrInvalidRevision = errors.New("c4_invalid_revision")
	ErrInvalidPath     = errors.New("c4_invalid_path")
	ErrPathConflict    = errors.New("c4_path_conflict")
)

// Component is the ownership declared in a specific Wiki revision. Containers
// can own a directory even when only a subset of their children declare paths.
type Component struct {
	Revision
	FQN          string        `json:"fqn"`
	Title        string        `json:"title"`
	Kind         string        `json:"kind"`
	Paths        []string      `json:"paths"`
	Contract     bool          `json:"contract"`
	Tests        []string      `json:"tests"`
	ClauseRefs   []string      `json:"-"`
	TestBindings []TestBinding `json:"test_bindings,omitempty"`
}

// TestBinding keeps the declared reference for diagnostics. The project
// catalog supplies the stable ID before any issue or display filtering.
type TestBinding struct {
	ClauseRef string `json:"clause_ref"`
	ClauseID  string `json:"clause_id,omitempty"`
	Test      string `json:"test,omitempty"`
	Reason    string `json:"reason,omitempty"`
	Recovery  string `json:"recovery_action,omitempty"`
}

// Only an absent field permits the single-clause shorthand.
func testBindings(e Element) []TestBinding {
	if _, ok := e.Metadata["testBindings"]; !ok {
		return nil
	}
	values := metadataValues(e, "testBindings")
	bindings := make([]TestBinding, 0, len(values))
	for _, raw := range values {
		var pair []string
		var b TestBinding
		err := json.Unmarshal([]byte(raw), &pair)
		if len(pair) > 0 {
			b.ClauseRef = strings.TrimSpace(pair[0])
		}
		if len(pair) > 1 {
			b.Test = pair[1]
		}
		if err != nil || len(pair) != 2 || b.ClauseRef == "" || strings.TrimSpace(b.Test) == "" {
			b.Reason = "invalid_test_binding"
		}
		bindings = append(bindings, b)
	}
	return bindings
}

func metadataValues(e Element, keys ...string) []string {
	values := []string{}
	for _, key := range keys {
		switch value := e.Metadata[key].(type) {
		case string:
			values = append(values, value)
		case []string:
			values = append(values, value...)
		case []any:
			for _, v := range value {
				if text, ok := v.(string); ok {
					values = append(values, text)
				}
			}
		}
	}
	return values
}

// Keep package prefixes in their own namespace. Use slash semantics even on
// Windows, and never resolve a Wiki path against the server's filesystem.
func normalizePath(raw string, freeText bool) (string, error) {
	value, pkg := strings.CutPrefix(strings.TrimSpace(raw), "pkg:")
	value = strings.ReplaceAll(value, "\\", "/")
	clean := path.Clean(value)
	if value == "" || path.IsAbs(clean) || clean == ".." || strings.HasPrefix(clean, "../") || strings.ContainsRune(value, '\x00') ||
		len(value) >= 3 && value[1:3] == ":/" {
		return "", ErrInvalidPath
	}
	// A section anchor or a test location can be a valid query without
	// denoting a directory. Never fall back to a parent for these values.
	if freeText && !pkg && strings.ContainsAny(value, "#:") {
		return "", nil
	}
	if strings.Contains(value, ":") {
		return "", ErrInvalidPath
	}
	if pkg {
		return "pkg:" + clean, nil
	}
	return clean, nil
}

type Ownership struct {
	Components []Component
	byPath     map[string]int
	byName     map[[2]string]int
}

func NewOwnership(models ...C4CanvasModel) (Ownership, error) {
	idx := Ownership{byPath: make(map[string]int), byName: make(map[[2]string]int)}
	for _, model := range models {
		if len(model.Diagnostics) != 0 {
			return Ownership{}, ErrInvalidRevision
		}
		for _, e := range model.Elements {
			c := Component{
				Revision: model.Revision, FQN: e.ID, Kind: e.Kind, Title: e.Title,
				Contract: slices.Contains(e.Tags, "contract"), Paths: []string{},
				Tests: metadataValues(e, "test"), ClauseRefs: metadataValues(e, "clause", "clauses"),
				TestBindings: testBindings(e),
			}
			for _, raw := range metadataValues(e, "path") {
				p, err := normalizePath(raw, false)
				if err != nil {
					return Ownership{}, err
				}
				if owner, exists := idx.byPath[p]; exists {
					if owner != len(idx.Components) {
						return Ownership{}, ErrPathConflict
					}
					continue
				}
				idx.byPath[p] = len(idx.Components)
				c.Paths = append(c.Paths, p)
			}
			idx.byName[[2]string{c.PageID, c.FQN}] = len(idx.Components)
			idx.Components = append(idx.Components, c)
		}
	}
	return idx, nil
}

// OwnerOf looks up complete path segments, most specific first.
func (idx Ownership) OwnerOf(raw string) (*Component, error) {
	return idx.lookupPath(raw, false)
}

// SearchPath is the path fallback for free text. Bare names must match an
// actual declaration. Only an explicit path may inherit the root directory.
func (idx Ownership) SearchPath(raw string) (*Component, error) {
	return idx.lookupPath(raw, true)
}

func (idx Ownership) lookupPath(raw string, freeText bool) (*Component, error) {
	p, err := normalizePath(raw, freeText)
	if err != nil || p == "" {
		return nil, err
	}
	prefix := ""
	if strings.HasPrefix(p, "pkg:") {
		prefix, p = "pkg:", strings.TrimPrefix(p, "pkg:")
	}
	bare := freeText && prefix == "" && !strings.ContainsAny(raw, "/\\")
	for {
		if i, ok := idx.byPath[prefix+p]; ok {
			return &idx.Components[i], nil
		}
		if p == "." || bare {
			return nil, nil
		}
		p = path.Dir(p)
	}
}

func (idx Ownership) Find(pageID, fqn string) *Component {
	if i, ok := idx.byName[[2]string{pageID, fqn}]; ok {
		return &idx.Components[i]
	}
	return nil
}

// Only a new element of the same kind inheriting the entire path set in
// one transition is a rename. A parent fallback or a split is not evidence.
func (idx Ownership) successor(old *Component, before Ownership) *Component {
	if old == nil {
		return nil
	}
	if next := idx.Find(old.PageID, old.FQN); next != nil {
		return next
	}
	if len(old.Paths) == 0 {
		return nil
	}
	i, ok := idx.byPath[old.Paths[0]]
	if !ok {
		return nil
	}
	next := &idx.Components[i]
	if next.PageID != old.PageID || next.Kind != old.Kind || len(next.Paths) != len(old.Paths) || before.Find(old.PageID, next.FQN) != nil {
		return nil
	}
	for _, p := range old.Paths {
		if owner, ok := idx.byPath[p]; !ok || owner != i {
			return nil
		}
	}
	return next
}

// Reference keeps the pinned declaration separate from its current owner.
type Reference struct {
	Component
	Status       string   `json:"status"`
	LastVerified int32    `json:"last_verified_revision_number"`
	CurrentFQN   string   `json:"current_fqn,omitempty"`
	CurrentPaths []string `json:"current_paths"`
}

func (c Component) Reference() Reference {
	return Reference{Component: c, Status: "active", LastVerified: c.Number, CurrentFQN: c.FQN, CurrentPaths: c.Paths}
}

// Advance follows adjacent revisions. Once a reference is deleted it cannot
// be revived by a later, unrelated component reusing the name or directory.
func (ref *Reference) Advance(before, after Ownership) {
	if ref.Status == "deleted" {
		return
	}
	c := after.successor(before.Find(ref.PageID, ref.CurrentFQN), before)
	if c == nil {
		ref.Status, ref.CurrentFQN, ref.CurrentPaths = "deleted", "", []string{}
		return
	}
	ref.CurrentFQN, ref.CurrentPaths = c.FQN, c.Paths
	if c.FQN != ref.FQN {
		ref.Status = "renamed"
	} else {
		ref.Status = "active"
		ref.LastVerified = c.Number
	}
}
