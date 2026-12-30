package agent

import (
	"os"
	"os/exec"
	"slices"
	"strconv"
)

// Only fresh OMP runs own a session directory. Preserve it once launched.
func (b *piBackend) removeUnstartedSession(sessionDir string) {
	if sessionDir != "" {
		if err := os.RemoveAll(sessionDir); err != nil && b.cfg.Logger != nil {
			b.cfg.Logger.Warn("omp failed-start session cleanup", "error", err)
		}
	}
}

func (b *piBackend) configureOmpAdvisor(cmd *exec.Cmd, label string, args []string) {
	if label == "omp" && b.cfg.Env[ompYouShouldKnowExtensionEnv] != "" {
		// Use the effective launch flags, including managed runtime_config and
		// per-agent overrides. The extension drops this variable on startup.
		cmd.Env = replaceEnvValue(cmd.Env, "MULTICA_OMP_YSK_ADVISOR", strconv.FormatBool(slices.Contains(args, "--advisor")))
	}
}
