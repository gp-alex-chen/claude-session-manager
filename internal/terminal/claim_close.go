package terminal

import (
	"errors"
	"sort"
	"sync"
)

// RuntimeTokens includes readers still finishing their cleanup. A close ticket
// must wait for that cleanup even after a PTY has begun closing.
func (m *Manager) RuntimeTokens() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	tokens := make([]string, 0, len(m.terms))
	for token := range m.terms {
		tokens = append(tokens, token)
	}
	sort.Strings(tokens)
	return tokens
}

// ClaimCloseSession detaches an exact instance under the lifecycle lock.
// validate may inspect bindings and claim provider identity, but must not close
// the PTY or call Manager lifecycle methods. The returned ticket runs outside
// app/provider locks, waits for cleanup, and cannot close a replacement token.
func (m *Manager) ClaimCloseSession(token string, validate func() bool) (func() error, error) {
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	m.mu.Lock()
	r := m.terms[token]
	m.mu.Unlock()
	if r == nil {
		return nil, nil
	}
	if validate != nil && !validate() {
		return nil, errors.New("终端已切换会话或身份尚未确认，未自动关闭")
	}
	m.mu.Lock()
	delete(m.terms, token)
	delete(m.persistIDByToken, token)
	m.mu.Unlock()
	r.discardOutput()
	var once sync.Once
	var closeErr error
	return func() error {
		once.Do(func() {
			r.discardOutput()
			closeErr = r.closeWithError()
			m.lifecycleMu.Lock()
			defer m.lifecycleMu.Unlock()
			m.mu.Lock()
			ids := m.openIDsLocked()
			replacement := m.terms[token] != nil
			m.mu.Unlock()
			m.persistWithRetry(ids)
			if !replacement {
				if cb := m.callbacks(); cb.Exit != nil {
					cb.Exit(token, ExitInfo{Killed: true})
				}
			}
		})
		return closeErr
	}, nil
}
