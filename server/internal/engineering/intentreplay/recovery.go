package intentreplay

import (
	"os"
	"os/exec"
)

// Fingerprint the installed tools on the execution host. A changed
// installation can recover a failed request without changing its identity.
func toolchain() string {
	paths := []string{os.Getenv("VDMJ_JAR")}
	for _, name := range []string{"java", "node", "quint", "git", "podman"} {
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
