// Package execenv manages isolated per-task execution environments for the daemon.
// Each task gets its own directory with injected context files. Repositories are
// checked out on demand by the agent via `multica repo checkout`.
package execenv

import (
	"log/slog"
	"path/filepath"
)

func reclaimLegacyKimiSkills(rootDir, workDir, provider string, logger *slog.Logger) {
	if provider == "kimi" {
		// Older daemons wrote Kimi skills under .kimi/skills. Reclaim only
		// manifest-owned skill dirs there, including prior-run scratch,
		// before refreshing into the current discovery root. User skills
		// absent from the manifest remain untouched.
		if err := removeReusedManagedSkillDirs(rootDir, filepath.Join(workDir, ".kimi", "skills")); err != nil {
			logger.Warn("execenv: reclaim legacy Kimi skill dirs on reuse failed", "error", err)
		}
	}
}
