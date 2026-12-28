//go:build !linux

package intentmodel

import "errors"

// No unrestricted fallback when the Linux process limits are unavailable.
func (*runner) command(string, ...string) ([]byte, int, error) {
	return nil, -1, errors.New("linux_model_runtime_required")
}
