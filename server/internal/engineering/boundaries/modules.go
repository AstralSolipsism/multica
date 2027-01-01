package boundaries

import (
	"encoding/json"
	"maps"
	"path"
	"strings"

	"golang.org/x/mod/modfile"
	"golang.org/x/mod/module"
	"golang.org/x/mod/semver"
)

// Each language has its own package namespace. Keep invalid manifests in
// byDir so they never silently inherit the enclosing module's identity.
type modules struct {
	byDir   map[string]manifest
	roots   map[string]string
	missing string
}

type manifest struct {
	dir          string
	name         string
	goMod        *modfile.File
	replacements map[string]module.Version
	deps         map[string]string
}

// An edit starting at line one can omit later use, require or replace directives.
func (f File) goManifestSource() string {
	if f.created {
		return f.source()
	}
	return f.Content
}

func goManifest(f File) manifest {
	mod, err := modfile.Parse(f.Path, []byte(f.goManifestSource()), nil)
	if err != nil || mod.Module == nil {
		return manifest{}
	}
	return manifest{name: mod.Module.Mod.Path, goMod: mod}
}

// Select exact versions before wildcard replacements within each manifest.
// A zero target means that the supplied manifests cannot identify a target.
func selectedReplacements(dir string, replacements []*modfile.Replace, versions map[string]string) map[string]module.Version {
	targets := map[string]module.Version{}
	for _, rep := range replacements {
		name := rep.Old.Path
		_, found := targets[name]
		switch {
		case rep.Old.Version == "" && found:
			continue
		case rep.Old.Version != "" && versions[name] == "":
			targets[name] = module.Version{}
			continue
		case rep.Old.Version != "" && rep.Old.Version != versions[name]:
			continue
		}
		target := rep.New
		if modfile.IsDirectoryPath(target.Path) {
			target.Path = strings.ReplaceAll(target.Path, "\\", "/")
			if !path.IsAbs(target.Path) {
				target.Path = path.Join(dir, target.Path)
			}
		}
		targets[name] = target
	}
	return targets
}

// Use the highest requirement declared by the supplied main modules.
// Conflicting targets need a workspace override before we can check the edge.
func (m modules) applyReplacements(members []manifest, overrides []*modfile.Replace) {
	versions := map[string]string{}
	for _, mod := range members {
		for _, req := range mod.goMod.Require {
			if semver.Compare(req.Mod.Version, versions[req.Mod.Path]) > 0 {
				versions[req.Mod.Path] = req.Mod.Version
			}
		}
	}
	targets := map[string]module.Version{}
	for _, mod := range members {
		for name, target := range selectedReplacements(mod.dir, mod.goMod.Replace, versions) {
			if prev, ok := targets[name]; ok && prev != target {
				target = module.Version{}
			}
			targets[name] = target
		}
	}
	maps.Copy(targets, selectedReplacements(".", overrides, versions))
	for _, mod := range members {
		delete(targets, mod.name)
		mod.replacements = targets
		m.byDir[mod.dir] = mod
	}
}

func (m *modules) resolveReplacements(work File, scope pathScope) {
	if work.Path != "" && !work.Deleted {
		m.workspace(work, scope)
	}
	for _, mod := range m.byDir {
		if mod.goMod != nil && mod.replacements == nil && len(mod.goMod.Replace) != 0 {
			m.applyReplacements([]manifest{mod}, nil)
		}
	}
}

func (m *modules) workspace(f File, scope pathScope) {
	src := f.goManifestSource()
	work, err := modfile.ParseWork(f.Path, []byte(src), nil)
	if err != nil || strings.TrimSpace(src) == "" {
		m.missing = f.Path
		return
	}
	var members []manifest
	for _, use := range work.Use {
		dir := path.Clean(strings.ReplaceAll(use.Path, "\\", "/"))
		if dir != "." && !validPath(dir) {
			continue
		}
		// Every member can affect the versions and replacements selected
		// for a controlled module, including siblings outside its root.
		name := path.Join(dir, "go.mod")
		scope.touch(name)
		mod := m.byDir[dir]
		if mod.goMod == nil {
			if m.missing == "" || name < m.missing {
				m.missing = name
			}
			continue
		}
		m.roots[mod.name] = mod.dir
		members = append(members, mod)
	}
	if m.missing == "" {
		m.applyReplacements(members, work.Replace)
	}
}

func packageManifest(f File) manifest {
	var pkg *struct {
		Name                 string
		Dependencies         map[string]string
		DevDependencies      map[string]string
		PeerDependencies     map[string]string
		OptionalDependencies map[string]string
	}
	if json.Unmarshal([]byte(f.source()), &pkg) != nil || pkg == nil {
		return manifest{}
	}
	entry := manifest{name: pkg.Name, deps: map[string]string{}}
	for _, group := range []map[string]string{pkg.Dependencies, pkg.DevDependencies, pkg.PeerDependencies, pkg.OptionalDependencies} {
		for name, version := range group {
			entry.deps[name] = version
		}
	}
	return entry
}

func (m *modules) add(file string, entry manifest) {
	if m.byDir == nil {
		m.byDir = map[string]manifest{}
		m.roots = map[string]string{}
	}
	entry.dir = path.Dir(file)
	m.byDir[entry.dir] = entry
	if entry.name != "" {
		m.roots[entry.name] = entry.dir
	}
}

func (m modules) nearest(file string) manifest {
	for dir := path.Dir(file); ; dir = path.Dir(dir) {
		if mod, found := m.byDir[dir]; found || dir == "." {
			return mod
		}
	}
}

// A valid child package can use dependencies declared by an ancestor.
// Missing or malformed package.json data leaves deps nil and stops lookup.
func (m modules) packageVersion(mod manifest, name string) (string, bool) {
	for mod.deps != nil {
		if version, ok := mod.deps[name]; ok || mod.dir == "." {
			return version, ok
		}
		mod = m.nearest(mod.dir)
	}
	return "", false
}

type scope int

const (
	undetermined scope = iota
	internal
	external
)

func (dep Import) relative(file string) bool {
	first, _, _ := strings.Cut(dep.Specifier, "/")
	return path.Ext(file) == ".csproj" || first == "." || first == ".."
}

// Match whole path segments, longest first. A dependency on a workspace
// package still needs an endpoint even when its manifest was omitted.
func (m modules) resolve(mod manifest, file string, dep Import) (string, scope) {
	spec := dep.Specifier
	pkg, named := strings.CutPrefix(dep.Resolved, "pkg:")
	if named {
		spec = pkg
	} else if dep.Resolved != "" {
		dep.Resolved = path.Clean(strings.ReplaceAll(dep.Resolved, "\\", "/"))
	}
	installed := strings.Contains("/"+dep.Resolved, "/node_modules/")
	switch {
	case dep.Resolved != "" && !named && !installed:
		return dep.Resolved, internal
	case spec == "" || path.IsAbs(spec):
		return "", internal
	case dep.relative(file):
		return path.Join(path.Dir(file), dep.Specifier), internal
	}
	for prefix := spec; prefix != "." && prefix != "/"; prefix = path.Dir(prefix) {
		if target, ok := mod.replacements[prefix]; ok {
			if target.Path == "" {
				return "", undetermined
			}
			if target.Version != "" {
				return "", external
			}
			return path.Join(target.Path, strings.TrimPrefix(spec, prefix)), internal
		}
		if root, ok := m.roots[prefix]; ok {
			return path.Join(root, strings.TrimPrefix(spec, prefix)), internal
		}
		if version, ok := m.packageVersion(mod, prefix); ok {
			if strings.HasPrefix(version, "workspace:") || strings.HasPrefix(version, "file:") || strings.HasPrefix(version, "link:") {
				return "", internal
			}
			return "", external
		}
	}
	// Go's module roots determine the internal namespace. Standard library
	// and other imports outside it need only explicit package mappings.
	// A missing go.mod is reported separately on the source file.
	if path.Ext(file) == ".go" || installed || strings.HasPrefix(spec, "node:") {
		return "", external
	}
	return "", undetermined
}
