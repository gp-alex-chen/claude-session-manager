package antigravity

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

// FileTerminalTarget is an explicit one-shot target, not permission to resume
// a session or a claim that its native editor has an empty draft.
type FileTerminalTarget struct {
	Token, ID, Dir string
	runtime        *antigravityRuntime
	pid            uint32
	started        uint64
}

func (p *Adapter) PrepareFileTerminal(token, id string) (*FileTerminalTarget, error) {
	p.mu.Lock()
	r := p.runtimes[token]
	p.mu.Unlock()
	if r == nil {
		return nil, errors.New("AG 终端未打开")
	}
	target := &FileTerminalTarget{Token: token, ID: id, Dir: r.dir, runtime: r}
	snapshot, err := p.fileTerminalSnapshot(target)
	if err != nil {
		return nil, err
	}
	target.pid, target.started = snapshot.NativePID, snapshot.NativeStarted
	return target, nil
}

func (p *Adapter) fileTerminalSnapshot(target *FileTerminalTarget) (antigravitySnapshot, error) {
	snapshot, err := p.terminalIdentitySnapshot(target)
	if err != nil {
		return antigravitySnapshot{}, err
	}
	if snapshot.AgentState != "idle" || snapshot.ConfirmationPending {
		return snapshot, fmt.Errorf("%w：请等待 AG 空闲并结束审批后再发送", provider.ErrReviewTargetBusy)
	}
	return snapshot, nil
}

func (p *Adapter) terminalIdentitySnapshot(target *FileTerminalTarget) (antigravitySnapshot, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	r := p.runtimes[target.Token]
	if r == nil || r != target.runtime || r.closing || r.ambiguous || !r.identitySeen || r.expectedID != target.ID || !strings.EqualFold(filepath.Clean(r.dir), filepath.Clean(target.Dir)) {
		return antigravitySnapshot{}, errors.New("AG 会话身份已变化，请重新确认")
	}
	unlock, err := lockAntigravitySnapshot(r.snapshotPath, false)
	if err != nil {
		return antigravitySnapshot{}, err
	}
	defer unlock()
	file, err := openAntigravitySnapshot(r.snapshotPath)
	if err != nil {
		return antigravitySnapshot{}, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, antigravitySnapshotLimit+1))
	var snapshot antigravitySnapshot
	if err != nil || len(data) > antigravitySnapshotLimit || json.Unmarshal(data, &snapshot) != nil || snapshot.ConversationID != target.ID {
		return snapshot, errors.New("AG 当前身份尚不能核验")
	}
	return snapshot, nil
}

func (p *Adapter) GuardFileTerminal(target *FileTerminalTarget, rootPID int) (func() error, func(), error) {
	snapshot, err := p.fileTerminalSnapshot(target)
	if err != nil {
		return nil, nil, err
	}
	if snapshot.NativePID != target.pid || snapshot.NativeStarted != target.started {
		return nil, nil, errors.New("AG 进程已变化，请重新确认")
	}
	alive, closeHandle, err := guardFileProcess(target.pid, target.started, target.runtime.bin, rootPID)
	if err != nil {
		return nil, nil, err
	}
	guard := func() error {
		if !alive() {
			return errors.New("AG 原生进程已退出，未继续提交")
		}
		current, err := p.fileTerminalSnapshot(target)
		if err != nil {
			return err
		}
		if current.NativePID != target.pid || current.NativeStarted != target.started {
			return errors.New("AG 原生进程已变化")
		}
		return nil
	}
	return guard, closeHandle, nil
}
