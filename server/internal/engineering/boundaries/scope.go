package boundaries

import (
	"path"
	"slices"
	"strings"

	"github.com/multica-ai/multica/server/internal/engineering/c4"
)

type pathScope struct {
	roots    []string
	tests    map[string]bool
	required map[string]bool
}

func (s pathScope) contains(name string) bool {
	return len(s.roots) == 0 || s.tests[name] || slices.ContainsFunc(s.roots, func(root string) bool {
		return root == "." || root == name || strings.HasPrefix(name, root+"/")
	})
}

// Keep the manifests that can supply a controlled path's module or workspace,
// including a changed ancestor manifest outside the declared roots.
func (s pathScope) touch(name string) {
	if s.required == nil || name == "" || s.required[name] {
		return
	}
	s.required[name] = true
	for dir := path.Dir(name); ; dir = path.Dir(dir) {
		s.required[path.Join(dir, "go.mod")] = true
		s.required[path.Join(dir, "package.json")] = true
		if dir == "." || dir == "/" {
			return
		}
	}
}

func (r *Report) scope(model *c4.C4CanvasModel, idx c4.Ownership, repository string) (pathScope, bool) {
	rules, err := model.BoundaryRules()
	switch {
	case err != nil:
		r.add(Finding{Kind: "uncovered", Rule: "invalid_boundary_scope", MissingBasis: err.Error(),
			RecoveryAction: "Fix boundaryRepositories and boundaryRoots on one internal top-level system in the Wiki model and rerun."})
	case !rules.Declared():
	case !c4.ValidRepository(repository):
		r.add(Finding{Kind: "uncovered", Rule: "missing_repository", MissingBasis: "linked PR target repository",
			RecoveryAction: "Link the PR, refresh its repository snapshot and rerun with --pr."})
	case len(rules.Repositories) > 0 && !slices.ContainsFunc(rules.Repositories, func(id string) bool {
		return c4.RepositoryKey(id) == c4.RepositoryKey(repository)
	}):
		return pathScope{}, true
	case len(rules.Roots) != 0:
		s := pathScope{roots: rules.Roots, tests: map[string]bool{}, required: map[string]bool{"go.work": true}}
		for _, root := range rules.Roots {
			s.touch(root)
		}
		for _, c := range idx.Components {
			for _, name := range c.Paths {
				if !strings.HasPrefix(name, "pkg:") {
					s.touch(name)
				}
			}
			for _, test := range c.Tests {
				name, _, _ := strings.Cut(test, "::")
				s.tests[name] = true
				s.touch(name)
			}
		}
		return s, false
	}
	// Absent or unusable declarations never narrow the original check.
	return pathScope{}, false
}
