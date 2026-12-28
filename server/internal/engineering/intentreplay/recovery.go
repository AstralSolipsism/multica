package intentreplay

import (
	"os"
	"os/exec"
	"path/filepath"
)

// FailedTool identifies only the installation implicated by the evaluator.
// A new installation permits another budgeted attempt. Version checks and
// execution stay with the evaluator, outside the reservation transaction.
func FailedTool(reason string) string {
	var path string
	switch reason {
	case "vdmj_4.7.0_unavailable":
		path = os.Getenv("VDMJ_JAR")
	case "java_unavailable", "java_17_required":
		path, _ = exec.LookPath("java")
	case "quint_unavailable", "quint_0.35.1_required":
		path, _ = exec.LookPath("quint")
	case "node_unavailable", "node_24_required":
		path, _ = exec.LookPath("node")
	default:
		return ""
	}
	if !filepath.IsAbs(path) {
		return ""
	}
	file, err := os.Stat(path)
	if err != nil || !file.Mode().IsRegular() {
		return ""
	}
	return Hash([]any{path, file.Size(), file.ModTime().UnixNano()})
}
