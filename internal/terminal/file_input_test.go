package terminal

import (
	"errors"
	"io"
	"sync"
	"testing"
)

func TestFileInputRejectsChangedInputAndReplacement(t *testing.T) {
	p := &fakePty{read: make(chan struct{})}
	m := NewManagerWithStart(Callbacks{}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })
	if err := m.Start("target", "fixture", "fixture"); err != nil {
		t.Fatal(err)
	}
	ticket, err := m.PrepareFileInput("target")
	if err != nil {
		t.Fatal(err)
	}
	m.Write("target", []byte("draft"))
	called := false
	if _, err = m.SubmitFileInput("target", ticket, "task", func() error { return nil }, func() error { called = true; return nil }); err == nil || called {
		t.Fatal("changed input must not dispatch")
	}
	ticket, _ = m.PrepareFileInput("target")
	m.Kill("target")
	p = &fakePty{read: make(chan struct{})}
	if err = m.Start("target", "fixture", "fixture"); err != nil {
		t.Fatal(err)
	}
	if _, err = m.SubmitFileInput("target", ticket, "task", func() error { return nil }, func() error { called = true; return nil }); err == nil || called {
		t.Fatal("replacement must not dispatch")
	}
	m.Kill("target")
}

type fileInputPty struct {
	Pty
	writes  [][]byte
	partial bool
}

func (p *fileInputPty) Write(b []byte) (int, error) {
	p.writes = append(p.writes, append([]byte(nil), b...))
	if p.partial {
		return len(b) - 1, nil
	}
	return len(b), nil
}

func TestFileInputDoesNotSubmitAfterPartialPaste(t *testing.T) {
	p := &fileInputPty{Pty: &fakePty{read: make(chan struct{})}, partial: true}
	m := NewManagerWithStart(Callbacks{}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })
	if err := m.Start("target", "fixture", "fixture"); err != nil {
		t.Fatal(err)
	}
	defer m.Kill("target")
	ticket, _ := m.PrepareFileInput("target")
	n, err := m.SubmitFileInput("target", ticket, "中文 file", func() error { return nil }, func() error { return nil })
	if !errors.Is(err, io.ErrShortWrite) || n == 0 || len(p.writes) != 1 {
		t.Fatalf("partial paste: %d %v %#v", n, err, p.writes)
	}
}

func TestFileInputJournalsBeforePasteAndGuardsBeforeEnter(t *testing.T) {
	p := &fileInputPty{Pty: &fakePty{read: make(chan struct{})}}
	m := NewManagerWithStart(Callbacks{}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })
	if err := m.Start("target", "fixture", "fixture"); err != nil {
		t.Fatal(err)
	}
	defer m.Kill("target")
	ticket, _ := m.PrepareFileInput("target")
	checks := 0
	journaled := false
	_, err := m.SubmitFileInput("target", ticket, "task", func() error {
		checks++
		if checks == 2 {
			return errors.New("native exited")
		}
		return nil
	}, func() error {
		if len(p.writes) != 0 {
			t.Fatal("write before journal")
		}
		journaled = true
		return nil
	})
	if err == nil || !journaled || len(p.writes) != 1 {
		t.Fatalf("must stop before Enter: %v %#v", err, p.writes)
	}
}

func TestFileInputNativeGuardDoesNotWaitForUpdateLifecycle(t *testing.T) {
	p := &fileInputPty{Pty: &fakePty{read: make(chan struct{})}}
	m := NewManagerWithStart(Callbacks{}, func([]string) error { return nil }, func(string, string, int, int, []string) (Pty, error) { return p, nil })
	if err := m.Start("target", "fixture", "fixture"); err != nil {
		t.Fatal(err)
	}
	ticket, _ := m.PrepareFileInput("target")
	var nativeGate sync.Mutex
	nativeGate.Lock()
	lifecycleHeld := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- m.CloseAllWithOptions(CloseAllOptions{SaveFirst: true, CaptureExtra: func() (map[string]string, func(bool)) {
			close(lifecycleHeld)
			nativeGate.Lock()
			return map[string]string{}, func(bool) { nativeGate.Unlock() }
		}})
	}()
	<-lifecycleHeld
	// This is the provider before-send context: native gate already held,
	// update owns lifecycleMu and waits for that gate. It must fail immediately.
	unchanged := m.FileInputUnchanged("target", ticket)
	nativeGate.Unlock()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if unchanged {
		t.Fatal("update must invalidate the in-flight confirmation")
	}
}
