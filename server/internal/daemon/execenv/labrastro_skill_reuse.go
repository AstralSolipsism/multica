package execenv

import "path/filepath"

// Older Kimi runs used .kimi/skills. Only reclaim manifest-owned directories
// inside the same rooted cleanup as the current discovery path.
func isLegacyKimiSkillDir(provider, parent, dir string) bool {
	return provider == "kimi" && filepath.Dir(dir) == filepath.Join(filepath.Dir(filepath.Dir(parent)), ".kimi", "skills")
}
