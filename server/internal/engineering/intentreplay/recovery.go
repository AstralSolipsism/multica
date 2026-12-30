package intentreplay

import (
	"os"
	"os/exec"
)

// Keep optional sampling and observation tools out of the base evaluator
// fingerprint. Installing either must not invalidate a VDM-only result.
func toolchain(commands []string, paths ...string) string {
	for _, name := range commands {
		path, _ := exec.LookPath(name)
		paths = append(paths, path)
	}
	var files []any
	for _, path := range paths {
		if file, err := os.Stat(path); err == nil {
			files = append(files, path, file.Size(), file.ModTime().UnixNano(), file.Mode())
		}
	}
	return Hash(files)
}
