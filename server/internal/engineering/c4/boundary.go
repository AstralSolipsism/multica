package c4

import (
	"errors"
	"net/url"
	"path"
	"slices"
	"strings"
)

// BoundaryRules apply to the entire revision. Roots carry no ownership.
type BoundaryRules struct {
	Repositories []string
	Roots        []string
}

// Repository identity includes the instance (and any deployment subpath)
// and the full namespace. A bare project name cannot identify a repository.
func ValidRepository(id string) bool {
	u, err := url.Parse("https://" + id)
	if err != nil || u.Hostname() == "" || strings.HasSuffix(u.Host, ":") || u.User != nil || strings.ContainsAny(id, " \\?#%*\t\n\r") {
		return false
	}
	name := strings.TrimPrefix(u.Path, "/")
	return path.Clean(name) == name && !strings.HasPrefix(name, "../") &&
		strings.Contains(name, "/") && !strings.HasPrefix(name, "/") &&
		(!strings.EqualFold(u.Host, "github.com") || strings.Count(name, "/") == 1)
}

// RepositoryKey folds the instance host and GitHub owner/name. Other
// forges retain the complete project path as in the VCS mirror.
func RepositoryKey(id string) string {
	host, name, _ := strings.Cut(id, "/")
	if strings.EqualFold(host, "github.com") {
		return strings.ToLower(id)
	}
	return strings.ToLower(host) + "/" + name
}

func (m C4CanvasModel) BoundaryRules() (BoundaryRules, error) {
	var rules BoundaryRules
	for _, e := range m.Elements {
		_, repos := e.Metadata["boundaryRepositories"]
		_, roots := e.Metadata["boundaryRoots"]
		if !repos && !roots {
			continue
		}
		if e.Kind != "system" || e.Parent != "" || slices.Contains(e.Tags, "external") || rules.Declared() {
			return BoundaryRules{}, errors.New("boundary declarations on one non-external top-level system")
		}
		if repos {
			rules.Repositories = metadataValues(e, "boundaryRepositories")
			if len(rules.Repositories) == 0 || slices.ContainsFunc(rules.Repositories, func(id string) bool { return !ValidRepository(id) }) {
				return BoundaryRules{}, errors.New("boundaryRepositories with complete host/namespace/repository identities")
			}
		}
		if roots {
			for _, raw := range metadataValues(e, "boundaryRoots") {
				root, err := normalizePath(raw, false)
				if err != nil || strings.HasPrefix(root, "pkg:") {
					return BoundaryRules{}, errors.New("repository-relative boundaryRoots")
				}
				rules.Roots = append(rules.Roots, root)
			}
			if len(rules.Roots) == 0 {
				return BoundaryRules{}, errors.New("non-empty boundaryRoots")
			}
		}
	}
	return rules, nil
}

func (b BoundaryRules) Declared() bool {
	return len(b.Repositories) != 0 || len(b.Roots) != 0
}
