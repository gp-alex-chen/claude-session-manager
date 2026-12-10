//go:build windows

package notify

import (
	"errors"
	"fmt"
	"os/exec"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

func configureProgramProcess(cmd *exec.Cmd) {
	winproc.ConfigureHidden(cmd)
}

// Start suspended so even a fast script cannot spawn outside the job before
// assignment. Cancelling or closing the job terminates its entire process tree.
func runProgramCommand(cmd *exec.Cmd) error {
	err := winproc.RunSuspendedInJob(cmd)
	var resumeErr *winproc.ResumeError
	if errors.As(err, &resumeErr) {
		return fmt.Errorf("启动通知程序失败: %w", resumeErr)
	}
	return err
}
