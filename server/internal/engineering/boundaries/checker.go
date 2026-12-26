// Package boundaries compares changed imports with one immutable Wiki model.
package boundaries

import (
	"path"
	"slices"
	"strings"

	"github.com/multica-ai/multica/server/internal/engineering/c4"
)

type Finding struct {
	Kind       string `json:"kind"`
	File       string `json:"file"`
	Line       int    `json:"line,omitempty"`
	Column     int    `json:"column,omitempty"`
	Source     string `json:"source,omitempty"`
	Target     string `json:"target,omitempty"`
	Dependency string `json:"dependency,omitempty"`
	Rule       string `json:"rule"`
}

type Report struct {
	Status                                 string
	Allowed, Forbidden, Unknown, Uncovered int32
	Findings                               []Finding
}

func (r *Report) add(f Finding) {
	switch f.Kind {
	case "allowed":
		r.Allowed++
	case "forbidden":
		r.Forbidden++
		r.Status = "violated"
	case "unknown":
		r.Unknown++
	case "uncovered":
		r.Uncovered++
	}
	if r.Status == "passed" && r.Unknown+r.Uncovered > 0 {
		r.Status = "passed_with_unknowns"
	}
	r.Findings = append(r.Findings, f)
}

func contains(parent, child string) bool {
	return parent == child || strings.HasPrefix(child, parent+".")
}

func classify(f Finding, edges []c4.Edge) Finding {
	switch {
	case f.Source == "" || f.Target == "":
		f.Kind, f.Rule = "unknown", "unresolved_dependency"
	case contains(f.Source, f.Target) || contains(f.Target, f.Source):
		f.Kind, f.Rule = "allowed", "within_component"
	case slices.ContainsFunc(edges, func(e c4.Edge) bool {
		// A child's relation projects upwards, never down onto siblings.
		return contains(f.Source, e.Source) && contains(f.Target, e.Target)
	}):
		f.Kind, f.Rule = "allowed", "declared_relation"
	default:
		f.Kind, f.Rule = "forbidden", "missing_directed_relation"
	}
	return f
}

func destination(idx c4.Ownership, file string, dep Import, root, module string) *c4.Component {
	if dep.Dynamic {
		return nil
	}
	spec := dep.Specifier
	var target string
	switch {
	case dep.Resolved != "":
		target = dep.Resolved
	case spec == "":
		return nil
	case path.Ext(file) == ".csproj" || strings.HasPrefix(spec, "./") || strings.HasPrefix(spec, "../"):
		if path.IsAbs(spec) {
			return nil
		}
		target = path.Join(path.Dir(file), spec)
	case module != "" && (spec == module || strings.HasPrefix(spec, module+"/")):
		target = path.Join(root, strings.TrimPrefix(spec, module))
	default:
		target = "pkg:" + spec
	}
	owner, _ := idx.OwnerOf(target)
	if owner == nil && module != "" && dep.Resolved == "" {
		owner, _ = idx.OwnerOf("pkg:" + spec)
	}
	return owner
}

func staticResource(file string) bool {
	switch path.Ext(file) {
	case ".md", ".txt", ".png", ".jpg", ".jpeg", ".svg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".sum":
		return true
	}
	return false
}

func (r *Report) checkContract(owner *c4.Component, filename string, byPath map[string]File) {
	if len(owner.Tests) == 0 {
		r.add(Finding{Kind: "uncovered", Source: owner.FQN, File: filename, Rule: "missing_test_declaration"})
	}
	for _, test := range owner.Tests {
		name, fn, _ := strings.Cut(test, "::")
		if !byPath[name].hasTest(fn) {
			r.add(Finding{Kind: "uncovered", Source: owner.FQN, File: name, Dependency: fn, Rule: "unverified_test"})
		}
	}
}

func (r *Report) checkImports(file File, source, root, module string, idx c4.Ownership, edges []c4.Edge) error {
	imports, complete := file.imports()
	if !complete {
		r.add(Finding{Kind: "uncovered", Source: source, File: file.Path, Rule: "incomplete_analysis"})
	}
	if len(imports) == 0 {
		return nil
	}
	added := make(map[int]bool, len(file.AddedLines))
	for _, line := range file.AddedLines {
		added[line] = true
	}
	for _, dep := range imports {
		if dep.Line < 1 || dep.Column < 0 {
			return ErrInvalidPatch
		}
		if file.AddedLines != nil && !added[dep.Line] {
			continue
		}
		f := Finding{Source: source, File: file.Path, Line: dep.Line, Column: dep.Column, Dependency: dep.Specifier}
		if to := destination(idx, file.Path, dep, root, module); to != nil {
			f.Target = to.FQN
		}
		r.add(classify(f, edges))
	}
	return nil
}

func Check(model *c4.C4CanvasModel, patch string, supplied []File) (Report, error) {
	r := Report{Status: "passed", Findings: []Finding{}}
	if model == nil {
		r.Status = "no_model"
		return r, nil
	}
	idx, err := c4.NewOwnership(*model)
	if err != nil {
		return r, err
	}
	files, err := inputFiles(patch, supplied)
	if err != nil {
		return r, err
	}
	byPath := map[string]File{}
	mods := modules{}
	for _, file := range files {
		if _, ok := byPath[file.Path]; ok || !validPath(file.Path) {
			return r, ErrInvalidPatch
		}
		byPath[file.Path] = file
		if path.Base(file.Path) == "go.mod" && !file.Deleted {
			mods.add(file)
		}
	}
	checked := map[string]bool{}
	hasPaths := slices.ContainsFunc(idx.Components, func(c c4.Component) bool { return len(c.Paths) > 0 })
	changed := false
	for _, file := range files {
		if file.ContextOnly {
			continue
		}
		changed = true
		if staticResource(file.Path) {
			if !hasPaths {
				r.add(Finding{Kind: "uncovered", File: file.Path, Rule: "missing_path"})
			}
			continue
		}
		root, module := mods.nearest(file.Path)
		owner, _ := idx.OwnerOf(file.Path)
		if owner == nil && module != "" && path.Ext(file.Path) == ".go" {
			owner, _ = idx.OwnerOf("pkg:" + path.Join(module, strings.TrimPrefix(path.Dir(file.Path), root)))
		}
		source := ""
		if owner == nil {
			r.add(Finding{Kind: "uncovered", File: file.Path, Rule: "missing_path"})
		} else {
			source = owner.FQN
			if owner.Contract && !checked[source] {
				checked[source] = true
				r.checkContract(owner, file.Path, byPath)
			}
		}
		if file.Deleted {
			continue
		}
		if path.Base(file.Path) == "go.mod" || path.Ext(file.Path) == ".go" {
			if module == "" {
				r.add(Finding{Kind: "uncovered", Source: source, File: file.Path, Rule: "missing_module"})
			}
			if path.Base(file.Path) == "go.mod" {
				continue
			}
		}
		if err := r.checkImports(file, source, root, module, idx, model.Edges); err != nil {
			return r, err
		}
	}
	if !changed {
		r.add(Finding{Kind: "uncovered", Rule: "no_changed_files"})
	}
	return r, nil
}
