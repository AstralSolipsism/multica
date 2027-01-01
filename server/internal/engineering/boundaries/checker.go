// Package boundaries compares changed imports with one immutable Wiki model.
package boundaries

import (
	"path"
	"slices"
	"strings"

	"github.com/multica-ai/multica/server/internal/engineering/c4"
)

type Finding struct {
	Kind           string `json:"kind"`
	File           string `json:"file"`
	Line           int    `json:"line,omitempty"`
	Column         int    `json:"column,omitempty"`
	Source         string `json:"source,omitempty"`
	Target         string `json:"target,omitempty"`
	Dependency     string `json:"dependency,omitempty"`
	Rule           string `json:"rule"`
	MissingBasis   string `json:"missing_basis,omitempty"`
	RecoveryAction string `json:"recovery_action,omitempty"`
}

type Report struct {
	Status                                 string
	Allowed, Forbidden, Unknown, Uncovered int32
	Findings                               []Finding
	ChangedPaths                           []string
	Reason                                 string
	ExcludedPaths                          []string
}

func (r *Report) add(f Finding) {
	switch f.Rule {
	case "missing_path":
		f.MissingBasis, f.RecoveryAction = "C4 source ownership", "Check metadata.path and pkg: mappings. Supply the owning manifest as context_only with --changed-files if applicable."
	case "missing_module":
		f.MissingBasis, f.RecoveryAction = "valid owning go.mod", "Supply the complete go.mod at its module root and rerun with --changed-files or --worktree."
	case "missing_test_declaration":
		f.MissingBasis, f.RecoveryAction = "contract test declaration", "Declare metadata.test for the component and rerun the boundary check."
	case "unverified_test":
		f.MissingBasis, f.RecoveryAction = "declared test entry point", "Include the test file and function as context_only and rerun the boundary check."
	case "no_changed_files":
		f.MissingBasis, f.RecoveryAction = "changed files", "Rerun the boundary check with the patch or changed files."
	}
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

func classify(f Finding, edges []c4.Edge) Finding {
	switch {
	case f.Source == "" || f.Target == "":
		f.Kind, f.Rule = "unknown", "unresolved_dependency"
		f.MissingBasis, f.RecoveryAction = "dependency endpoint", "Check the resolved path, workspace manifests and C4 metadata.path, then rerun the boundary check."
	case c4.SameBranch(f.Source, f.Target):
		f.Kind, f.Rule = "allowed", "within_component"
	case slices.ContainsFunc(edges, func(e c4.Edge) bool {
		return e.ProjectsTo(f.Source, f.Target)
	}):
		f.Kind, f.Rule = "allowed", "declared_relation"
	default:
		f.Kind, f.Rule = "forbidden", "missing_directed_relation"
	}
	return f
}

// Changed files and resolved imports use the same repository path first,
// then the package name from the nearest manifest.
func (m modules) owner(idx c4.Ownership, target string) *c4.Component {
	owner, _ := idx.OwnerOf(target)
	if owner != nil || target != "." && !validPath(target) {
		return owner
	}
	// A resolved import can be the module directory itself. Even an
	// invalid manifest there must stop lookup before the parent.
	mod, root := m.byDir[target]
	var name string
	if !root {
		mod = m.nearest(target)
		name = strings.TrimPrefix(target, mod.dir+"/")
	}
	if mod.name == "" {
		return nil
	}
	owner, _ = idx.OwnerOf("pkg:" + path.Join(mod.name, name))
	return owner
}

func (m modules) dependency(f Finding, dep Import, mod manifest, idx c4.Ownership, edges []c4.Edge, scope pathScope) Finding {
	if dep.Dynamic && dep.Resolved == "" {
		f.Kind, f.Rule = "unknown", "unresolved_dependency"
		f.MissingBasis, f.RecoveryAction = "static import target", "Resolve the dynamic target and rerun with the native analyzer's import results."
		return f
	}
	// Bundler queries select a loader, not a different repository file.
	if path.Ext(f.File) != ".go" {
		dep.Specifier, _, _ = strings.Cut(dep.Specifier, "?")
		dep.Resolved, _, _ = strings.Cut(dep.Resolved, "?")
	}
	target, origin := m.resolve(mod, f.File, dep)
	if origin == undetermined && path.Ext(f.File) == ".go" {
		f.Kind, f.Rule = "uncovered", "incomplete_analysis"
		f.MissingBasis, f.RecoveryAction = "effective Go module version and replacement", "Check require and replace directives in go.mod and go.work, then rerun with --worktree."
		return f
	}
	owner := m.owner(idx, target)
	if owner == nil && strings.HasPrefix(dep.Resolved, "pkg:") {
		owner, _ = idx.OwnerOf(dep.Resolved)
	}
	if owner == nil && dep.Specifier != "" && !dep.relative(f.File) {
		owner, _ = idx.OwnerOf("pkg:" + dep.Specifier)
	}
	switch {
	case owner != nil:
		f.Target = owner.FQN
	case origin == external:
		return Finding{}
	case origin == undetermined:
		f.Kind, f.Rule = "uncovered", "incomplete_analysis"
		f.MissingBasis, f.RecoveryAction = "package or alias resolution", "Supply package.json as context_only or imports[].resolved and rerun with --changed-files."
		return f
	case validPath(target) && f.Source == "" && !scope.contains(f.File) && !scope.contains(target):
		// Both endpoints are known to be outside this partial model.
		return Finding{}
	}
	scope.touch(target)
	return classify(f, edges)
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

func checkImports(file File, source string, mods modules, mod manifest, idx c4.Ownership, edges []c4.Edge, scope pathScope) ([]Finding, error) {
	var findings []Finding
	var missing Finding
	switch {
	case mods.missing != "" && (file.Path == "go.work" || path.Ext(file.Path) == ".go"):
		missing = Finding{Kind: "uncovered", Source: source, File: file.Path, Rule: "incomplete_analysis",
			MissingBasis: "valid workspace manifest " + mods.missing, RecoveryAction: "Restore the workspace manifests and rerun with --worktree or include them as context_only."}
	case mod.name == "" && (path.Base(file.Path) == "go.mod" || path.Ext(file.Path) == ".go"):
		missing = Finding{Kind: "uncovered", Source: source, File: file.Path, Rule: "missing_module"}
	case path.Base(file.Path) == "package.json" && mod.deps == nil:
		missing = Finding{Kind: "uncovered", Source: source, File: file.Path, Rule: "incomplete_analysis",
			MissingBasis: "valid package.json", RecoveryAction: "Supply the complete package.json at this path with --changed-files."}
	}
	if file.Path == "go.work" || path.Base(file.Path) == "go.mod" || path.Base(file.Path) == "package.json" {
		if missing.Kind != "" {
			findings = append(findings, missing)
		}
		return findings, nil
	}
	imports, complete := file.imports()
	if !complete {
		// An incomplete parse or a move from a controlled path can hide
		// dependencies even when the diff contains no visible imports.
		from := file.renamedFrom
		if file.importParser() != nil || from != "" && (scope.contains(from) || scope.required[from]) {
			scope.touch(file.Path)
		}
		findings = append(findings, Finding{Kind: "uncovered", Source: source, File: file.Path, Rule: "incomplete_analysis",
			MissingBasis: "complete import analysis", RecoveryAction: "Rerun with full Go or project sources, or supply native imports via --changed-files. Use [] only after verifying there are no imports."})
	}
	added := make(map[int]bool, len(file.AddedLines))
	for _, line := range file.AddedLines {
		added[line] = true
	}
	for _, dep := range imports {
		if dep.Line < 1 || dep.Column < 0 {
			return nil, ErrInvalidPatch
		}
		if file.AddedLines != nil && !added[dep.Line] {
			continue
		}
		f := Finding{Source: source, File: file.Path, Line: dep.Line, Column: dep.Column, Dependency: dep.Specifier}
		if missing.Kind != "" && missing.Line == 0 {
			// Without the owning module or workspace, this added import
			// could still resolve to a controlled endpoint.
			scope.touch(file.Path)
			missing.Line, missing.Column, missing.Dependency = dep.Line, dep.Column, dep.Specifier
		}
		if result := mods.dependency(f, dep, mod, idx, edges, scope); result.Kind != "" {
			scope.touch(file.Path)
			findings = append(findings, result)
		}
	}
	if missing.Kind != "" {
		findings = append(findings, missing)
	}
	return findings, nil
}

func Check(model *c4.C4CanvasModel, repository, patch string, supplied []File) (Report, error) {
	r := Report{Status: "passed", Findings: []Finding{}, ChangedPaths: []string{}}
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
	scope, outside := r.scope(model, idx, repository)
	byPath := map[string]File{}
	var goMods, packages modules
	for _, file := range files {
		if _, ok := byPath[file.Path]; ok || !validPath(file.Path) {
			return r, ErrInvalidPatch
		}
		byPath[file.Path] = file
		if !file.ContextOnly {
			r.ChangedPaths = append(r.ChangedPaths, file.Path)
		}
		if !outside && !file.Deleted {
			switch path.Base(file.Path) {
			case "go.mod":
				goMods.add(file.Path, goManifest(file))
			case "package.json":
				packages.add(file.Path, packageManifest(file))
			}
		}
	}
	if len(r.ChangedPaths) == 0 {
		r.add(Finding{Kind: "uncovered", Rule: "no_changed_files"})
		return r, nil
	}
	if outside {
		r.Status, r.Reason = "not_applicable", "repository_out_of_scope"
		return r, nil
	}
	goMods.resolveReplacements(byPath["go.work"], scope)
	// Resolve the added edges first. A controlled import can make a changed
	// target relevant even when that target precedes its source in the diff.
	type analysis struct {
		owner   *c4.Component
		imports []Finding
	}
	results := make([]analysis, len(r.ChangedPaths))
	for i, name := range r.ChangedPaths {
		file := byPath[name]
		mods := packages
		if file.Path == "go.work" || path.Base(file.Path) == "go.mod" || path.Ext(file.Path) == ".go" {
			mods = goMods
		}
		mod := mods.nearest(file.Path)
		owner := mods.owner(idx, file.Path)
		source := ""
		if owner != nil {
			source = owner.FQN
			scope.touch(file.Path)
		}
		var imports []Finding
		if !file.Deleted {
			imports, err = checkImports(file, source, mods, mod, idx, model.Edges, scope)
			if err != nil {
				return r, err
			}
		}
		results[i] = analysis{owner, imports}
	}
	checked := map[string]bool{}
	for i, name := range r.ChangedPaths {
		if !scope.contains(name) && !scope.required[name] {
			r.ExcludedPaths = append(r.ExcludedPaths, name)
			continue
		}
		a := results[i]
		if owner := a.owner; owner == nil {
			r.add(Finding{Kind: "uncovered", File: name, Rule: "missing_path"})
		} else if owner.Contract && !checked[owner.FQN] {
			checked[owner.FQN] = true
			r.checkContract(owner, name, byPath)
		}
		for _, finding := range a.imports {
			r.add(finding)
		}
	}
	if len(r.ExcludedPaths) == len(r.ChangedPaths) {
		r.Status, r.Reason, r.ExcludedPaths = "not_applicable", "paths_out_of_scope", nil
	}
	return r, nil
}
