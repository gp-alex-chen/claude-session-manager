// Package rpc provides transport primitives without owning any agent policy.
package rpc

import (
	"io"
	"os/exec"
	"sync"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

// StartProcess starts a hidden stdio transport. The caller supplies command,
// context, environment, working directory and stderr policy.
func StartProcess(cmd *exec.Cmd) (*ProcessConn, error) {
	winproc.ConfigureHidden(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		stdin.Close()
		stdout.Close()
		return nil, err
	}
	return &ProcessConn{reader: stdout, writer: stdin, cmd: cmd}, nil
}

type ProcessConn struct {
	reader io.ReadCloser
	writer io.WriteCloser
	cmd    *exec.Cmd
	once   sync.Once
}

func (p *ProcessConn) Close() error {
	p.once.Do(func() {
		p.writer.Close()
		done := make(chan struct{})
		go func() { _ = p.cmd.Wait(); close(done) }()
		timer := time.NewTimer(2 * time.Second)
		defer timer.Stop()
		select {
		case <-done:
		case <-timer.C:
			_ = p.cmd.Process.Kill()
			<-done
		}
		p.reader.Close()
	})
	return nil
}

// Abort is used only for a dirty/cancelled metadata transport. Normal Close
// still allows the native helper its bounded graceful shutdown interval.
func (p *ProcessConn) Abort() error {
	p.once.Do(func() {
		_ = p.cmd.Process.Kill()
		_ = p.writer.Close()
		_ = p.reader.Close()
		_ = p.cmd.Wait()
	})
	return nil
}

func (p *ProcessConn) Read(b []byte) (int, error)  { return p.reader.Read(b) }
func (p *ProcessConn) Write(b []byte) (int, error) { return p.writer.Write(b) }

// PID identifies the started native process. Exited reports its reaped state;
// call Exited after Close or Abort returns, not concurrently with shutdown.
func (p *ProcessConn) PID() int     { return p.cmd.Process.Pid }
func (p *ProcessConn) Exited() bool { return p.cmd.ProcessState != nil && p.cmd.ProcessState.Exited() }
