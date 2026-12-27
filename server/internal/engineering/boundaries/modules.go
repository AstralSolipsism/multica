package boundaries

import (
	"encoding/json"
	"path"
	"strings"

	"golang.org/x/mod/modfile"
)

// Each language has its own package namespace. Keep invalid manifests in
// byDir so they never silently inherit the enclosing module's identity.
type modules struct {
	byDir     map[string]manifest
	roots     map[string]string
	missing   string
	overrides map[string]string
}

type manifest struct {
	dir          string
	name         string
	replacements map[string]string
	deps         map[string]string
}

func goManifest(f File) manifest {
	mod, err := modfile.Parse(f.Path, []byte(f.source()), nil)
	if err != nil || mod.Module == nil {
		return manifest{}
	}
	return manifest{name: mod.Module.Mod.Path, replacements: localReplacements(f.Path, mod.Replace)}
}

func localReplacements(file string, replacements []*modfile.Replace) map[string]string {
	dirs := map[string]string{}
	for _, rep := range replacements {
		if modfile.IsDirectoryPath(rep.New.Path) {
			dir := strings.ReplaceAll(rep.New.Path, "\\", "/")
			if !path.IsAbs(dir) {
				dir = path.Join(path.Dir(file), dir)
			}
			dirs[rep.Old.Path] = dir
		}
	}
	return dirs
}

func (m *modules) workspace(f File) {
	// A first-line edit can still omit later use and replace directives.
	src := f.Content
	if f.created {
		src = f.source()
	}
	work, err := modfile.ParseWork(f.Path, []byte(src), nil)
	if err != nil || strings.TrimSpace(src) == "" {
		m.missing = f.Path
		return
	}
	m.overrides = localReplacements(f.Path, work.Replace)
	for _, use := range work.Use {
		dir := path.Clean(strings.ReplaceAll(use.Path, "\\", "/"))
		if (dir == "." || validPath(dir)) && m.byDir[dir].name == "" {
			m.missing = path.Join(dir, "go.mod")
			return
		}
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
	}
	installed := strings.Contains("/"+dep.Resolved, "/node_modules/")
	if path.Ext(file) != ".go" {
		resource := spec
		if dep.Resolved != "" && !named {
			resource = dep.Resolved
		}
		resource, _, _ = strings.Cut(resource, "?")
		if staticResource(resource) {
			return "", external
		}
	}
	switch {
	case dep.Resolved != "" && !named && !installed:
		return dep.Resolved, internal
	case spec == "" || path.IsAbs(spec):
		return "", internal
	case dep.relative(file):
		return path.Join(path.Dir(file), dep.Specifier), internal
	}
	for prefix := spec; prefix != "." && prefix != "/"; prefix = path.Dir(prefix) {
		for _, roots := range []map[string]string{m.overrides, mod.replacements, m.roots} {
			if root, ok := roots[prefix]; ok {
				return path.Join(root, strings.TrimPrefix(spec, prefix)), internal
			}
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
