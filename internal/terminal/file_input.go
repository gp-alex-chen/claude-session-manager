package terminal

import (
	"errors"
	"io"
	"strings"
	"unicode"
)

// FileInputTicket is one in-memory confirmation bound to a PTY instance and
// its input revision. It is never restored across application lifetimes.
type FileInputTicket struct {
	ref      *ptyRef
	revision uint64
	RootPID  int
}

func (m *Manager) FileInputUnchanged(token string, ticket *FileInputTicket) bool {
	// Native send guards may already hold provider write gates. A close/update
	// can own lifecycleMu while waiting on those gates, so this check must never
	// wait for a Manager lock. Busy means a fresh confirmation is required.
	if ticket == nil || !m.lifecycleMu.TryLock() {
		return false
	}
	defer m.lifecycleMu.Unlock()
	if !m.mu.TryLock() {
		return false
	}
	r := m.terms[token]
	m.mu.Unlock()
	if r == nil || r != ticket.ref || !r.opMu.TryLock() {
		return false
	}
	defer r.opMu.Unlock()
	if !r.mu.TryLock() {
		return false
	}
	defer r.mu.Unlock()
	return !r.closed && !r.exitRecorded && r.pty != nil && r.inputRevision == ticket.revision
}

func (m *Manager) PrepareFileInput(token string) (*FileInputTicket, error) {
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	m.mu.Lock()
	r := m.terms[token]
	m.mu.Unlock()
	if r == nil {
		return nil, errors.New("目标终端未打开")
	}
	r.opMu.Lock()
	defer r.opMu.Unlock()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || r.exitRecorded || r.pty == nil {
		return nil, errors.New("目标终端已关闭")
	}
	ticket := &FileInputTicket{ref: r, revision: r.inputRevision}
	if native, ok := r.pty.(interface{ Pid() int }); ok {
		ticket.RootPID = native.Pid()
	}
	return ticket, nil
}

// SubmitFileInput serializes paste and Enter with manual input, close and
// replacement. A partial paste or changed native guard never receives Enter.
func (m *Manager) SubmitFileInput(token string, ticket *FileInputTicket, text string, guard, beforeSend func() error) (int, error) {
	if ticket == nil || guard == nil || beforeSend == nil || strings.TrimSpace(text) == "" || len(text) > 8<<10 {
		return 0, errors.New("文件指令无效")
	}
	for _, r := range text {
		if unicode.IsControl(r) {
			return 0, errors.New("文件指令必须为单行文本")
		}
	}
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	m.mu.Lock()
	r := m.terms[token]
	m.mu.Unlock()
	if r == nil || r != ticket.ref {
		return 0, errors.New("目标终端已关闭或替换，请重新确认")
	}
	r.opMu.Lock()
	defer r.opMu.Unlock()
	r.mu.Lock()
	p, alive := r.pty, !r.closed && !r.exitRecorded
	r.mu.Unlock()
	if p == nil || !alive || r.inputRevision != ticket.revision {
		return 0, errors.New("终端输入已变化，请重新确认输入区")
	}
	if err := guard(); err != nil {
		return 0, err
	}
	if err := beforeSend(); err != nil {
		return 0, err
	}
	r.inputRevision++
	paste := []byte("\x1b[200~" + text + "\x1b[201~")
	n, err := p.Write(paste)
	if err != nil {
		return n, err
	}
	if n != len(paste) {
		return n, io.ErrShortWrite
	}
	if err = guard(); err != nil {
		return n, err
	}
	submitted, err := p.Write([]byte("\r"))
	n += submitted
	if err == nil && submitted != 1 {
		err = io.ErrShortWrite
	}
	return n, err
}
