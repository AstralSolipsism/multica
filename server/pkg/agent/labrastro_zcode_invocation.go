package agent

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var zcodeWrapperWordRe = regexp.MustCompile(`"([^"]*)"|'([^']*)'|([^\s"']+)`)

const zcodeWrapperMaxBytes = 16 << 10

// resolveZcodeScript returns the Node entry behind executable, so the files
// ZCode ships beside that entry can be located when `zcode` on PATH is not the
// script itself. It follows a symlink to a .cjs/.mjs file and reads a small
// `#!` launcher for the absolute script path it runs; the official installer
// writes `exec node "<install dir>/current/bin/zcode.mjs" "$@"`. Anything else
// (a native build, a launcher whose script is missing or not spelled out as an
// absolute path) is returned unchanged.
func resolveZcodeScript(executable string) string {
	if isNodeScriptPath(executable) {
		return executable
	}
	if target, err := filepath.EvalSymlinks(executable); err == nil && isNodeScriptPath(target) {
		return target
	}
	file, err := os.Open(executable)
	if err != nil {
		return executable
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, zcodeWrapperMaxBytes+1))
	if err != nil || len(data) > zcodeWrapperMaxBytes || !bytes.HasPrefix(data, []byte("#!")) {
		return executable
	}
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "#") {
			continue
		}
		for _, word := range zcodeWrapperWordRe.FindAllStringSubmatch(line, -1) {
			script := word[1] + word[2] + word[3]
			if !isNodeScriptPath(script) || !filepath.IsAbs(script) {
				continue
			}
			// The CLI locates its companion files from the real entry, so a
			// versioned install behind a `current` symlink resolves the same way.
			target, err := filepath.EvalSymlinks(script)
			if err != nil {
				continue
			}
			if info, err := os.Stat(target); err == nil && info.Mode().IsRegular() {
				return target
			}
		}
	}
	return executable
}

// zcodeBuiltinProviderConfig returns the provider config ZCode ships beside
// the Node entry script, or "" when script is not a Node entry or none of the
// known layouts has one.
func zcodeBuiltinProviderConfig(script string) string {
	if !isNodeScriptPath(script) {
		return ""
	}
	dir := filepath.Dir(script)
	for _, config := range []string{
		// Desktop app bundle: Resources/glm/zcode.cjs.
		filepath.Join(dir, "..", "config", "provider", "zcode-builtin.json"),
		// CLI bundle entry: zcode.cjs with provider/ beside it.
		filepath.Join(dir, "provider", "zcode-builtin.json"),
		// Standalone install: bin/zcode.mjs launching agent/zcode.cjs.
		filepath.Join(dir, "..", "agent", "provider", "zcode-builtin.json"),
	} {
		if info, err := os.Stat(config); err == nil && info.Mode().IsRegular() {
			return config
		}
	}
	return ""
}
