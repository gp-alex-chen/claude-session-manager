package antigravity

import (
	"errors"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// The reviewer is running a command. Only the receiving editor must be idle.
func (p *Adapter) ReviewCaller(token string, root int, client uint32) (string, func() error, error) {
	id, ok := p.ConfirmedRuntimeSession(token)
	p.mu.Lock()
	r := p.runtimes[token]
	p.mu.Unlock()
	if !ok || r == nil {
		return "", nil, errors.New("AG 审核身份尚未确认")
	}
	source := &FileTerminalTarget{Token: token, ID: id, Dir: r.dir, runtime: r}
	snapshot, err := p.terminalIdentitySnapshot(source)
	if err != nil {
		return "", nil, err
	}
	pid, started := snapshot.NativePID, snapshot.NativeStarted
	h, exe, clientStart, err := fileProcessDetails(client)
	if err != nil {
		return "", nil, err
	}
	windows.CloseHandle(h)
	if !strings.EqualFold(filepath.Clean(exe), filepath.Clean(p.config.HelperExecutable)) || clientStart < started {
		return "", nil, errors.New("审核请求未来自当前 TheOne 助手")
	}
	parents, err := fileProcessParents()
	if err != nil {
		return "", nil, err
	}
	ancestor := parents[client]
	for i := 0; i < 24 && ancestor != 0 && ancestor != pid; i++ {
		ancestor = parents[ancestor]
	}
	if pid == 0 || ancestor != pid {
		return "", nil, errors.New("调用进程不属于当前 AG 审核会话")
	}
	_, release, err := guardFileProcess(pid, started, r.bin, root)
	if err != nil {
		return "", nil, err
	}
	release()
	check := func() error {
		current, err := p.terminalIdentitySnapshot(source)
		if err != nil {
			return err
		}
		if current.NativePID != pid || current.NativeStarted != started {
			return errors.New("审核进程已更换")
		}
		h, _, created, err := fileProcessDetails(pid)
		if err != nil {
			return err
		}
		defer windows.CloseHandle(h)
		state, err := windows.WaitForSingleObject(h, 0)
		if err != nil || state != uint32(windows.WAIT_TIMEOUT) || created != started {
			return errors.New("审核进程已退出")
		}
		return nil
	}
	return id, check, nil
}
