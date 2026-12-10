//go:build windows

package provider

import (
	"errors"
	"fmt"
	"os/exec"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

// Assign the suspended app-server to an owned job before it can create its
// code-mode host or workers. No user/global daemon process is touched.
func startSharedCodexCommand(cmd *exec.Cmd) (func(), error) {
	stop, err := winproc.StartSuspendedInJob(cmd)
	var resumeErr *winproc.ResumeError
	if errors.As(err, &resumeErr) {
		return nil, fmt.Errorf("启动共享 Codex 失败: %w", resumeErr)
	}
	return stop, err
}
