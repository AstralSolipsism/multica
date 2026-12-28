// Package boundaries compares changed imports with one immutable Wiki model.
package boundaries

import (
	"path"
	"slices"
	"strings"

	"golang.org/x/text/language"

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
}

func (r *Report) add(f Finding) {
	switch f.Rule {
	case "missing_path":
		f.MissingBasis, f.RecoveryAction = "C4 source ownership", "Map the source in metadata.path and rerun the boundary check."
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
	if owner != nil || !validPath(target) {
		return owner
	}
	mod := m.nearest(target)
	if mod.name == "" {
		return nil
	}
	name := strings.TrimPrefix(target, mod.dir+"/")
	if mod.goMod != nil && path.Ext(name) == ".go" {
		name = path.Dir(name)
	}
	owner, _ = idx.OwnerOf("pkg:" + path.Join(mod.name, name))
	return owner
}

func (m modules) dependency(f Finding, dep Import, mod manifest, idx c4.Ownership, edges []c4.Edge) Finding {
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
	case origin == internal && path.Ext(f.File) != ".go" && validPath(target) && staticResource(target):
		return Finding{}
	case origin == undetermined:
		f.Kind, f.Rule = "uncovered", "incomplete_analysis"
		f.MissingBasis, f.RecoveryAction = "package or alias resolution", "Supply package.json as context_only or imports[].resolved and rerun with --changed-files."
		return f
	}
	return classify(f, edges)
}

// Bundles under locales use <tag>.json, brand/<tag>.json or <tag>/<namespace>.json.
func localeResource(file string) bool {
	stem, ok := strings.CutSuffix(path.Base(file), ".json")
	if !ok || stem == "" {
		return false
	}
	dir := path.Dir(file)
	folder := path.Base(dir)
	if folder != "locales" && path.Base(path.Dir(dir)) != "locales" {
		return false
	}
	tag := stem
	if folder != "locales" && folder != "brand" {
		// Namespaces are single stems. Keep compiler and package-manager
		// metadata subject to checks even inside a language directory.
		prefix, _, _ := strings.Cut(stem, "-")
		if prefix == "package" || prefix == "npm" || strings.HasSuffix(prefix, "config") || strings.Contains(stem, ".") {
			return false
		}
		tag = folder
	}
	_, err := language.Parse(tag)
	return err == nil
}

func staticResource(file string) bool {
	switch strings.ToLower(path.Ext(file)) {
	case ".md", ".txt", ".png", ".jpg", ".jpeg", ".svg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".sum", ".css", ".scss", ".ttf", ".otf", ".avif":
		return true
	}
	return localeResource(file)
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

func (r *Report) checkImports(file File, source string, mods modules, mod manifest, idx c4.Ownership, edges []c4.Edge) error {
	var missing Finding
	switch {
	case mods.missing != "" && (file.Path == "go.work" || path.Ext(file.Path) == ".go"):
		missing = Finding{Kind: "uncovered", Source: source, File: file.Path, Rule: "incomplete_analysis",
			MissingBasis: "valid workspace manifest " + mods.missing, RecoveryAction: "Restore the workspace manifests and rerun with --worktree or include them as context_only."}
	case mod.name == "" && (path.Base(file.Path) == "go.mod" || path.Ext(file.Path) == ".go"):
		missing = Finding{Kind: "uncovered", Source: source, File: file.Path, Rule: "missing_module"}
	}
	if file.Path == "go.work" || path.Base(file.Path) == "go.mod" || path.Base(file.Path) == "package.json" {
		if missing.Kind != "" {
			r.add(missing)
		}
		return nil
	}
	imports, complete := file.imports()
	if !complete {
		r.add(Finding{Kind: "uncovered", Source: source, File: file.Path, Rule: "incomplete_analysis",
			MissingBasis: "complete import analysis", RecoveryAction: "Rerun with full Go or project sources, or native imports via --changed-files."})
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
		if missing.Kind != "" && missing.Line == 0 {
			missing.Line, missing.Column, missing.Dependency = dep.Line, dep.Column, dep.Specifier
		}
		if result := mods.dependency(f, dep, mod, idx, edges); result.Kind != "" {
			r.add(result)
		}
	}
	if missing.Kind != "" {
		r.add(missing)
	}
	return nil
}

func Check(model *c4.C4CanvasModel, patch string, supplied []File) (Report, error) {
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
	byPath := map[string]File{}
	var goMods, packages modules
	for _, file := range files {
		if _, ok := byPath[file.Path]; ok || !validPath(file.Path) {
			return r, ErrInvalidPatch
		}
		byPath[file.Path] = file
		if !file.Deleted {
			switch path.Base(file.Path) {
			case "go.mod":
				goMods.add(file.Path, goManifest(file))
			case "package.json":
				packages.add(file.Path, packageManifest(file))
			}
		}
	}
	goMods.resolveReplacements(byPath["go.work"])
	checked := map[string]bool{}
	hasPaths := slices.ContainsFunc(idx.Components, func(c c4.Component) bool { return len(c.Paths) > 0 })
	for _, file := range files {
		if file.ContextOnly {
			continue
		}
		r.ChangedPaths = append(r.ChangedPaths, file.Path)
		mods := packages
		if file.Path == "go.work" || path.Base(file.Path) == "go.mod" || path.Ext(file.Path) == ".go" {
			mods = goMods
		}
		mod := mods.nearest(file.Path)
		owner := mods.owner(idx, file.Path)
		resource := len(file.Imports) == 0 && staticResource(file.Path)
		source := ""
		if owner == nil {
			if !hasPaths || !resource {
				r.add(Finding{Kind: "uncovered", File: file.Path, Rule: "missing_path"})
			}
		} else {
			source = owner.FQN
			if owner.Contract && !checked[source] {
				checked[source] = true
				r.checkContract(owner, file.Path, byPath)
			}
		}
		if file.Deleted || resource {
			continue
		}
		if err := r.checkImports(file, source, mods, mod, idx, model.Edges); err != nil {
			return r, err
		}
	}
	if len(r.ChangedPaths) == 0 {
		r.add(Finding{Kind: "uncovered", Rule: "no_changed_files"})
	}
	return r, nil
}
