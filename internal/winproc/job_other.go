//go:build !windows

package winproc

import (
	"os/exec"
	"sync"
)

// The application targets Windows; retain the prior non-Windows fallbacks.
type Job struct{}

func NewJob() (*Job, error)         { return &Job{}, nil }
func (*Job) AttachPID(int) error    { return nil }
func (*Job) Terminate(uint32) error { return nil }
func (*Job) Close() error           { return nil }

func ConfigureHidden(*exec.Cmd) {}

func StartSuspendedInJob(cmd *exec.Cmd) (func(), error) {
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	var once sync.Once
	return func() { once.Do(func() { _ = cmd.Process.Kill() }) }, nil
}

func RunSuspendedInJob(cmd *exec.Cmd) error { return cmd.Run() }
