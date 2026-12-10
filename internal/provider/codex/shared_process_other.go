//go:build !windows

package codex

import (
	"os/exec"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

func startSharedCodexCommand(cmd *exec.Cmd) (func(), error) {
	return winproc.StartSuspendedInJob(cmd)
}
