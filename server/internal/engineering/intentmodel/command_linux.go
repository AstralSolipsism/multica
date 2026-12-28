package intentmodel

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"syscall"
)

// prlimit execs the tool in place. Keep stdout bounded even for a broken
// model. Never use stderr or fragments of a diagnostic as evidence.
func (r *runner) command(tool string, args ...string) ([]byte, int, error) {
	path, err := exec.LookPath(tool)
	if err != nil {
		return nil, -1, errors.New(tool + "_unavailable")
	}
	remaining := r.limits.CPU - r.used.CPU
	if remaining <= 0 {
		return nil, -1, errors.New("cpu_limit")
	}
	output, err := os.Create(r.file("stdout"))
	if err != nil {
		return nil, -1, errors.New("model_workspace_unavailable")
	}
	defer output.Close()
	l := []string{"--core=0", "--fsize=4194304", fmt.Sprintf("--as=%d", min(r.limits.Memory, 2048)<<20), fmt.Sprintf("--cpu=%d", (min(remaining, 60000)+999)/1000), "--", path}
	cmd := exec.CommandContext(r.ctx, "/usr/bin/prlimit", append(l, args...)...)
	cmd.Dir = r.dir
	cmd.Env = []string{"HOME=" + r.dir, "LANG=C.UTF-8", "MALLOC_ARENA_MAX=2"}
	cmd.Stdout = output
	err = cmd.Run()
	if state := cmd.ProcessState; state != nil {
		r.used.CPU += (state.UserTime() + state.SystemTime()).Milliseconds()
		peak := state.SysUsage().(*syscall.Rusage).Maxrss
		r.used.Memory = max(r.used.Memory, (int64(peak)+1023)/1024)
	}
	if r.ctx.Err() != nil {
		return nil, -1, errors.New("timeout_or_cancelled")
	}
	if err != nil && (cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != 1) {
		return nil, -1, errors.New(tool + "_failed_or_limit_exceeded")
	}
	if r.used.CPU > r.limits.CPU || r.used.Memory > r.limits.Memory {
		return nil, -1, errors.New("resource_limit")
	}
	out, err := os.ReadFile(output.Name())
	if err != nil {
		return nil, -1, errors.New("model_output_unavailable")
	}
	return out, cmd.ProcessState.ExitCode(), nil
}
