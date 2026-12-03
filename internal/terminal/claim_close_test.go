package terminal

import (
	"testing"
)

func TestClaimCloseSessionTicketOnlyClosesClaimedInstance(t *testing.T) {
	old, replacement := &fakePty{read: make(chan struct{})}, &fakePty{read: make(chan struct{})}
	next := old
	m := NewManagerWithStart(Callbacks{}, nil, func(string, string, int, int, []string) (Pty, error) { return next, nil })
	if err := m.Start("fixture", "test", "work"); err != nil {
		t.Fatal(err)
	}
	if _, err := m.ClaimCloseSession("fixture", func() bool { return false }); err == nil || !m.IsRunning("fixture") {
		t.Fatal("failed guard changed runtime", err)
	}
	finish, err := m.ClaimCloseSession("fixture", func() bool { return true })
	if err != nil || finish == nil || m.IsRunning("fixture") {
		t.Fatal(err)
	}
	next = replacement
	if err := m.Start("fixture", "test", "work"); err != nil {
		t.Fatal(err)
	}
	defer m.CloseAll()
	if err := finish(); err != nil {
		t.Fatal(err)
	}
	if err := finish(); err != nil {
		t.Fatal(err)
	}
	if old.closeCount() != 1 || replacement.closeCount() != 0 || !m.IsRunning("fixture") {
		t.Fatal(old.closeCount(), replacement.closeCount())
	}
}
