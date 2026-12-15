//go:build windows

package terminal

import (
	"context"
	"errors"
	"fmt"
	"sync"

	"github.com/UserExistsError/conpty"
	"golang.org/x/sys/windows"
)

// conptyProcess pairs conpty.ConPty with an independent process handle so
// process-exit observation wakes immediately on exit or cancellation without
// racing ConPty.Close closing its internal ProcessInformation handle.
type conptyProcess struct {
	*conpty.ConPty
	mu      sync.Mutex
	proc    windows.Handle
	closed  bool
	waiting bool
}

func productionStart(cmdLine, dir string, cols, rows int, env []string) (Pty, error) {
	p, err := conpty.Start(cmdLine,
		conpty.ConPtyDimensions(cols, rows),
		conpty.ConPtyWorkDir(dir),
		conpty.ConPtyEnv(env),
	)
	if err != nil {
		return nil, err
	}
	pid := p.Pid()
	if pid <= 0 {
		_ = p.Close()
		return nil, errors.New("terminal process id unavailable")
	}
	proc, openErr := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if openErr != nil {
		_ = p.Close()
		return nil, fmt.Errorf("open terminal process handle: %w", openErr)
	}
	return &conptyProcess{ConPty: p, proc: proc}, nil
}

func (c *conptyProcess) Close() error {
	c.mu.Lock()
	c.closed = true
	var handleToClose windows.Handle
	if !c.waiting && c.proc != 0 {
		handleToClose = c.proc
		c.proc = 0
	}
	c.mu.Unlock()

	err := c.ConPty.Close()
	if handleToClose != 0 {
		_ = windows.CloseHandle(handleToClose)
	}
	return err
}

func (c *conptyProcess) WaitExit(ctx context.Context) (ExitInfo, error) {
	c.mu.Lock()
	if c.closed || c.proc == 0 || c.waiting {
		c.mu.Unlock()
		return ExitInfo{}, errors.New("process handle unavailable")
	}
	c.waiting = true
	h := c.proc
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		c.waiting = false
		var handleToClose windows.Handle
		if c.closed && c.proc != 0 {
			handleToClose = c.proc
			c.proc = 0
		}
		c.mu.Unlock()
		if handleToClose != 0 {
			_ = windows.CloseHandle(handleToClose)
		}
	}()

	cancelEv, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return ExitInfo{}, err
	}
	stopCancel := make(chan struct{})
	cancelDone := make(chan struct{})
	go func() {
		defer close(cancelDone)
		select {
		case <-ctx.Done():
			_ = windows.SetEvent(cancelEv)
		case <-stopCancel:
		}
	}()
	defer func() {
		close(stopCancel)
		<-cancelDone
		_ = windows.CloseHandle(cancelEv)
	}()

	handles := []windows.Handle{h, cancelEv}
	waitRes, err := windows.WaitForMultipleObjects(handles, false, windows.INFINITE)
	if err != nil {
		return ExitInfo{}, err
	}
	if waitRes != windows.WAIT_OBJECT_0 {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ExitInfo{}, ctxErr
		}
		return ExitInfo{}, errors.New("wait canceled")
	}
	// WAIT_OBJECT_0 proves the process object is signaled (terminated), so any
	// 32-bit exit code — including 259 (STILL_ACTIVE) — is a real exit code.
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil {
		return ExitInfo{}, nil
	}
	return ExitInfo{Code: code, HasCode: true}, nil
}
