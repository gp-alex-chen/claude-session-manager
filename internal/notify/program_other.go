//go:build !windows

package notify

import (
	"os/exec"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

func configureProgramProcess(cmd *exec.Cmd) { winproc.ConfigureHidden(cmd) }
func runProgramCommand(cmd *exec.Cmd) error { return winproc.RunSuspendedInJob(cmd) }
