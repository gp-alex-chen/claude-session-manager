package terminal

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakePty struct {
	mu          sync.Mutex
	closed      int
	writes      int
	resizes     int
	writeStart  chan struct{}
	resizeStart chan struct{}
	allowWrite  chan struct{}
	allowResize chan struct{}
	read        chan struct{}
	readStart   chan struct{}
	readDone    chan struct{}
}

func (p *fakePty) Read([]byte) (int, error) {
	if p.readStart != nil {
		signal(p.readStart)
	}
	if p.read != nil {
		<-p.read
	}
	if p.readDone != nil {
		closeOnce(p.readDone)
	}
	return 0, io.EOF
}
func (p *fakePty) Write([]byte) (int, error) {
	p.mu.Lock()
	p.writes++
	p.mu.Unlock()
	if p.writeStart != nil {
		signal(p.writeStart)
		<-p.allowWrite
	}
	return 1, nil
}
func (p *fakePty) Resize(int, int) error {
	p.mu.Lock()
	p.resizes++
	p.mu.Unlock()
	if p.resizeStart != nil {
		signal(p.resizeStart)
		<-p.allowResize
	}
	return nil
}
func (p *fakePty) Close() error {
	p.mu.Lock()
	p.closed++
	p.mu.Unlock()
	if p.read != nil {
		closeOnce(p.read)
	}
	return nil
}
func (p *fakePty) closeCount() int  { p.mu.Lock(); defer p.mu.Unlock(); return p.closed }
func (p *fakePty) writeCount() int  { p.mu.Lock(); defer p.mu.Unlock(); return p.writes }
func (p *fakePty) resizeCount() int { p.mu.Lock(); defer p.mu.Unlock(); return p.resizes }

func signal(ch chan struct{}) {
	select {
	case <-ch:
	default:
		close(ch)
	}
}
func closeOnce(ch chan struct{}) {
	select {
	case <-ch:
	default:
		close(ch)
	}
}

func TestPtyCloseIsIdempotent(t *testing.T) {
	p := &fakePty{}
	r := &ptyRef{pty: p}
	r.Close()
	r.Close()
	r.Close()
	if got := p.closeCount(); got != 1 {
		t.Fatalf("close count=%d, want 1", got)
	}
}

func TestUnboundNativeLaunchNeverWritesCanonicalRuntimeToOpenSessions(t *testing.T) {
	pty := &fakePty{read: make(chan struct{})}
	var snapshots [][]string
	m := NewManagerWithStart(Callbacks{}, func(ids []string) error { snapshots = append(snapshots, append([]string(nil), ids...)); return nil }, func(string, string, int, int, []string) (Pty, error) { return pty, nil })
	key := "antigravity:01900000-0000-7000-8000-000000000001"
	if err := m.StartUnboundWithOptions(key, "fixture", t.TempDir(), nil, nil); err != nil {
		t.Fatal(err)
	}
	if len(m.OpenIDs()) != 0 {
		t.Fatal("unconfirmed canonical runtime persisted")
	}
	m.CloseAll()
	for _, ids := range snapshots {
		if len(ids) != 0 {
			t.Fatal("identity briefly reached disk before verification", ids)
		}
	}
}

func TestWriteAndCloseAreMutuallyExclusive(t *testing.T) {
	p := &fakePty{writeStart: make(chan struct{}), allowWrite: make(chan struct{})}
	r := &ptyRef{pty: p}
	writeDone := make(chan struct{})
	go func() { _, _ = r.Write([]byte("x")); close(writeDone) }()
	<-p.writeStart
	closeDone := make(chan struct{})
	go func() { r.Close(); close(closeDone) }()
	select {
	case <-closeDone:
		t.Fatal("Close raced ahead of blocked Write")
	default:
	}
	close(p.allowWrite)
	<-writeDone
	<-closeDone
	if got := p.writeCount(); got != 1 {
		t.Fatalf("blocked Write count=%d, want 1", got)
	}
	_, _ = r.Write([]byte("after"))
	if got := p.writeCount(); got != 1 {
		t.Fatalf("Write after Close touched PTY, count=%d", got)
	}
}

func TestResizeAndCloseAreMutuallyExclusive(t *testing.T) {
	p := &fakePty{resizeStart: make(chan struct{}), allowResize: make(chan struct{})}
	r := &ptyRef{pty: p}
	resizeDone := make(chan struct{})
	go func() { _ = r.Resize(80, 24); close(resizeDone) }()
	<-p.resizeStart
	closeDone := make(chan struct{})
	go func() { r.Close(); close(closeDone) }()
	select {
	case <-closeDone:
		t.Fatal("Close raced ahead of blocked Resize")
	default:
	}
	close(p.allowResize)
	<-resizeDone
	<-closeDone
	if got := p.resizeCount(); got != 1 {
		t.Fatalf("blocked Resize count=%d, want 1", got)
	}
	_ = r.Resize(80, 24)
	if got := p.resizeCount(); got != 1 {
		t.Fatalf("Resize after Close touched PTY, count=%d", got)
	}
}

func TestStartFailureKeepsOldPTY(t *testing.T) {
	old := &fakePty{read: make(chan struct{})}
	var calls atomic.Int32
	start := func(cmd, dir string, cols, rows int, env []string) (Pty, error) {
		if calls.Add(1) == 2 {
			return nil, errors.New("start failed")
		}
		return old, nil
	}
	m := NewManagerWithStart(Callbacks{}, nil, start)
	if err := m.Start("session", "first", "."); err != nil {
		t.Fatal(err)
	}
	if err := m.Start("session", "second", "."); err == nil {
		t.Fatal("expected start failure")
	}
	if !m.IsRunning("session") {
		t.Fatal("old PTY was not retained")
	}
	m.mu.Lock()
	current := m.terms["session"]
	m.mu.Unlock()
	if current == nil || current.pty != old {
		t.Fatal("old PTY identity was not retained after failed replacement")
	}
	if old.closeCount() != 0 {
		t.Fatal("old PTY was closed after failed replacement")
	}
	m.Kill("session")
}

func TestStartPersistsErrorWithoutTearingDownPTY(t *testing.T) {
	sentinel := errors.New("persist failed")
	p := &fakePty{read: make(chan struct{})}
	var reported atomic.Int32
	m := NewManagerWithStart(Callbacks{}, func([]string) error { return sentinel }, func(string, string, int, int, []string) (Pty, error) { return p, nil })
	m.SetPersistErrorHandler(func(err error) {
		if errors.Is(err, sentinel) {
			reported.Add(1)
		}
	})
	if err := m.Start("session", "cmd", "."); err != nil {
		t.Fatalf("Start returned persistence error: %v", err)
	}
	if !m.IsRunning("session") {
		t.Fatal("PTY was torn down after persistence error")
	}
	m.mu.Lock()
	current := m.terms["session"]
	m.mu.Unlock()
	if current == nil || current.pty != p {
		t.Fatal("PTY is not the current identity after persistence error")
	}
	if got := reported.Load(); got != 1 {
		t.Fatalf("persist error reports=%d, want 1", got)
	}
	m.Kill("session")
}

func TestConcurrentStartsLeaveOneClosedAndOneCurrent(t *testing.T) {
	var calls atomic.Int32
	var mu sync.Mutex
	var made []*fakePty
	start := func(cmd, dir string, cols, rows int, env []string) (Pty, error) {
		p := &fakePty{read: make(chan struct{})}
		mu.Lock()
		made = append(made, p)
		mu.Unlock()
		calls.Add(1)
		return p, nil
	}
	m := NewManagerWithStart(Callbacks{}, nil, start)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); _ = m.Start("same", "one", ".") }()
	go func() { defer wg.Done(); _ = m.Start("same", "two", ".") }()
	wg.Wait()
	if calls.Load() != 2 {
		t.Fatalf("start calls=%d, want 2", calls.Load())
	}
	mu.Lock()
	first, second := made[0], made[1]
	mu.Unlock()
	if first.closeCount()+second.closeCount() != 1 {
		t.Fatalf("closed counts=%d, want exactly one replaced PTY", first.closeCount()+second.closeCount())
	}
	if !m.IsRunning("same") {
		t.Fatal("no current PTY")
	}
	m.Kill("same")
}

func TestOldReaderCannotDeleteReplacementOrEmitExit(t *testing.T) {
	old := &fakePty{}
	next := &fakePty{}
	var persistCalls atomic.Int32
	exits := make(chan string, 2)
	m := NewManagerWithStart(Callbacks{Exit: func(token string, _ ExitInfo) { exits <- token }}, func([]string) error { persistCalls.Add(1); return nil }, nil)
	oldRef := &ptyRef{pty: old}
	nextRef := &ptyRef{pty: next}
	m.terms["same"] = nextRef
	m.finishRead("same", oldRef)
	if persistCalls.Load() != 0 {
		t.Fatal("old reader persisted after replacement")
	}
	select {
	case got := <-exits:
		t.Fatalf("old reader emitted Exit for %q", got)
	default:
	}
	if !m.IsRunning("same") {
		t.Fatal("old reader removed replacement")
	}
	m.mu.Lock()
	if m.terms["same"] != nextRef {
		t.Fatal("replacement identity changed")
	}
	m.mu.Unlock()
	m.Kill("same")
}

func TestOpenIDsSortedAndFiltersTemporaryClosedAndNil(t *testing.T) {
	m := NewManagerWithStart(Callbacks{}, nil, nil)
	closed := &ptyRef{pty: &fakePty{}, closed: true}
	m.terms["session-b"] = &ptyRef{pty: &fakePty{}}
	m.terms["session-a"] = &ptyRef{pty: &fakePty{}}
	m.terms["new-temp"] = &ptyRef{pty: &fakePty{}}
	m.terms["closed"] = closed
	m.terms["nil"] = nil
	got := m.OpenIDs()
	if len(got) != 2 || got[0] != "session-a" || got[1] != "session-b" {
		t.Fatalf("OpenIDs=%v", got)
	}
}

func TestAdoptedTemporarySessionPersistsRealIDWithoutChangingRuntimeToken(t *testing.T) {
	var persisted [][]string
	p := &fakePty{read: make(chan struct{})}
	m := NewManagerWithStart(Callbacks{}, func(ids []string) error {
		persisted = append(persisted, append([]string(nil), ids...))
		return nil
	}, func(string, string, int, int, []string) (Pty, error) {
		return p, nil
	})

	if err := m.Start("new-1", "cmd", "."); err != nil {
		t.Fatal(err)
	}
	persisted = nil

	if err := m.BindIdentity("new-1", "real-1", false); err != nil {
		t.Fatal(err)
	}
	if got := m.OpenIDs(); !reflect.DeepEqual(got, []string{"real-1"}) {
		t.Fatalf("OpenIDs after adoption = %v, want [real-1]", got)
	}
	m.mu.Lock()
	current := m.terms["new-1"]
	m.mu.Unlock()
	if current == nil || current.pty != p {
		t.Fatal("adoption changed the runtime token or PTY identity")
	}

	m.CloseAll()
	if len(persisted) == 0 || !reflect.DeepEqual(persisted[len(persisted)-1], []string{"real-1"}) {
		t.Fatalf("persisted snapshots = %v, want the final snapshot to contain [real-1]", persisted)
	}
}

func TestCodexSwitchSuppressesOldIdentityUntilNewThreadIsSaved(t *testing.T) {
	oldKey := "codex:01900000-0000-7000-8000-000000000001"
	newKey := "codex:01900000-0000-7000-8000-000000000002"
	for _, token := range []string{"new-codex-switch", oldKey} {
		t.Run(token, func(t *testing.T) {
			var saved []string
			m := NewManagerWithStart(Callbacks{}, func(ids []string) error { saved = ids; return nil }, func(string, string, int, int, []string) (Pty, error) { return &fakePty{read: make(chan struct{})}, nil })
			if err := m.Start(token, "codex", "."); err != nil {
				t.Fatal(err)
			}
			if err := m.BindIdentity(token, oldKey, true); err != nil {
				t.Fatal(err)
			}
			if err := m.UnbindIdentity(token); err != nil {
				t.Fatal(err)
			}
			if len(saved) != 0 || len(m.OpenIDs()) != 0 {
				t.Fatal("old thread leaked into restore snapshot", saved, m.OpenIDs())
			}
			if err := m.BindIdentity(token, newKey, true); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(saved, []string{newKey}) || !m.IsSession(token, newKey) {
				t.Fatal("wrong switched identity", saved)
			}
			m.Kill(token)
			if err := m.BindIdentity(token, oldKey, true); err == nil || len(m.OpenIDs()) != 0 {
				t.Fatal("late identity resurrected closed terminal")
			}
		})
	}
}

func TestAdoptionPersistenceErrorIsReturnedAndRetriedIdempotently(t *testing.T) {
	sentinel := errors.New("persist failed")
	var shouldFail atomic.Bool
	var persistCalls atomic.Int32
	m := NewManagerWithStart(Callbacks{}, func([]string) error {
		persistCalls.Add(1)
		if shouldFail.Load() {
			return sentinel
		}
		return nil
	}, func(string, string, int, int, []string) (Pty, error) {
		return &fakePty{read: make(chan struct{})}, nil
	})

	if err := m.Start("new-retry", "cmd", "."); err != nil {
		t.Fatal(err)
	}
	shouldFail.Store(true)
	if err := m.BindIdentity("new-retry", "real-retry", false); !errors.Is(err, sentinel) {
		t.Fatalf("first adoption error = %v, want %v", err, sentinel)
	}
	if got := m.OpenIDs(); !reflect.DeepEqual(got, []string{"real-retry"}) {
		t.Fatalf("OpenIDs after failed adoption = %v", got)
	}

	shouldFail.Store(false)
	if err := m.BindIdentity("new-retry", "real-retry", false); err != nil {
		t.Fatalf("idempotent adoption retry failed: %v", err)
	}
	if got := persistCalls.Load(); got != 3 {
		t.Fatalf("persist calls = %d, want start + failed adoption + retry", got)
	}
	m.CloseAll()
}

func TestAdoptedTemporarySessionKeepsIdentityAcrossReplacement(t *testing.T) {
	first := &fakePty{read: make(chan struct{})}
	second := &fakePty{read: make(chan struct{})}
	var starts atomic.Int32
	m := NewManagerWithStart(Callbacks{}, nil, func(string, string, int, int, []string) (Pty, error) {
		if starts.Add(1) == 1 {
			return first, nil
		}
		return second, nil
	})

	if err := m.Start("new-replacement", "cmd", "."); err != nil {
		t.Fatal(err)
	}
	if err := m.BindIdentity("new-replacement", "real-replacement", false); err != nil {
		t.Fatal(err)
	}
	if err := m.Start("new-replacement", "cmd", "."); err != nil {
		t.Fatal(err)
	}
	if got := m.OpenIDs(); !reflect.DeepEqual(got, []string{"real-replacement"}) {
		t.Fatalf("OpenIDs after adopted replacement = %v, want [real-replacement]", got)
	}
	m.CloseAll()
}

func TestAdoptedOldReaderCannotDeleteReplacement(t *testing.T) {
	old := &ptyRef{pty: &fakePty{}}
	next := &ptyRef{pty: &fakePty{}}
	m := NewManagerWithStart(Callbacks{}, nil, nil)
	m.terms["new-reader"] = next
	m.persistIDByToken["new-reader"] = "real-reader"

	m.finishRead("new-reader", old)

	if got := m.OpenIDs(); !reflect.DeepEqual(got, []string{"real-reader"}) {
		t.Fatalf("OpenIDs after old adopted reader exit = %v, want [real-reader]", got)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.terms["new-reader"] != next || m.persistIDByToken["new-reader"] != "real-reader" {
		t.Fatal("old adopted reader changed the replacement identity")
	}
}

func TestPersistenceFailureCanBeRetriedAfterKill(t *testing.T) {
	sentinel := errors.New("persist failed")
	var failures atomic.Int32
	var calls atomic.Int32
	m := NewManagerWithStart(Callbacks{}, func(ids []string) error {
		calls.Add(1)
		if failures.Load() > 0 && failures.Add(-1) >= 0 {
			return sentinel
		}
		return nil
	}, func(string, string, int, int, []string) (Pty, error) {
		return &fakePty{read: make(chan struct{})}, nil
	})

	if err := m.Start("kill-retry", "cmd", "."); err != nil {
		t.Fatal(err)
	}
	failures.Store(2)
	m.Kill("kill-retry")
	if got := calls.Load(); got != 3 {
		t.Fatalf("calls after failed kill = %d, want start + kill + immediate retry", got)
	}
	if err := m.RetryPersistence(); err != nil {
		t.Fatalf("RetryPersistence failed: %v", err)
	}
	if got := calls.Load(); got != 4 {
		t.Fatalf("calls after retry = %d, want 4", got)
	}
	if got := m.OpenIDs(); len(got) != 0 {
		t.Fatalf("OpenIDs after kill = %v, want empty", got)
	}
}

func TestCloseAllRetriesFailedRestoreSnapshot(t *testing.T) {
	sentinel := errors.New("persist failed")
	var calls atomic.Int32
	m := NewManagerWithStart(Callbacks{}, func(ids []string) error {
		if calls.Add(1) == 1 {
			return sentinel
		}
		return nil
	}, nil)
	m.terms["restore-me"] = &ptyRef{pty: &fakePty{}}

	m.CloseAll()
	if got := calls.Load(); got != 2 {
		t.Fatalf("CloseAll persistence calls = %d, want failed call + immediate retry", got)
	}
	if err := m.RetryPersistence(); err != nil {
		t.Fatalf("unexpected pending persistence after successful retry: %v", err)
	}
}

func TestCloseAllIsIdempotentWithoutOverwritingRestoreSnapshot(t *testing.T) {
	var persisted [][]string
	m := NewManagerWithStart(Callbacks{}, func(ids []string) error {
		persisted = append(persisted, append([]string(nil), ids...))
		return nil
	}, nil)
	m.terms["restore-me"] = &ptyRef{pty: &fakePty{}}

	m.CloseAll()
	m.CloseAll()
	if len(persisted) != 1 || !reflect.DeepEqual(persisted[0], []string{"restore-me"}) {
		t.Fatalf("idempotent CloseAll snapshots = %v", persisted)
	}
}

func TestCloseAllWithPendingAndForgetExcludesCancelledAdoption(t *testing.T) {
	var persisted [][]string
	m := NewManagerWithStart(Callbacks{}, func(ids []string) error {
		persisted = append(persisted, append([]string(nil), ids...))
		return nil
	}, nil)
	m.terms["new-cancelled"] = &ptyRef{pty: &fakePty{}}
	m.persistIDByToken["new-cancelled"] = "real-cancelled"

	m.CloseAllWithOptions(CloseAllOptions{Forget: []string{"new-cancelled"}})
	if len(persisted) != 1 || len(persisted[0]) != 0 {
		t.Fatalf("cancelled adoption snapshot = %v, want empty", persisted)
	}
}

func TestCancelledAdoptionOverridesStaleFailedSnapshotWhenAlreadyClosed(t *testing.T) {
	var persisted [][]string
	m := NewManagerWithStart(Callbacks{}, func(ids []string) error {
		persisted = append(persisted, append([]string(nil), ids...))
		return nil
	}, nil)
	m.persistDirty = true
	m.persistRetryIDs = []string{"stale-real"}

	m.CloseAllWithOptions(CloseAllOptions{Forget: []string{"new-cancelled"}})
	if len(persisted) != 1 || len(persisted[0]) != 0 {
		t.Fatalf("cancelled stale snapshot = %v, want empty", persisted)
	}
}

func TestCloseAllPersistsOpenIDsBeforeClearing(t *testing.T) {
	var persisted [][]string
	m := NewManagerWithStart(Callbacks{}, func(ids []string) error {
		persisted = append(persisted, ids)
		return nil
	}, nil)
	first := &ptyRef{pty: &fakePty{}}
	second := &ptyRef{pty: &fakePty{}}
	m.terms["session-b"] = second
	m.terms["session-a"] = first
	m.terms["new-temporary"] = &ptyRef{pty: &fakePty{}}
	m.terms["closed"] = &ptyRef{pty: &fakePty{}, closed: true}
	m.terms[""] = &ptyRef{pty: &fakePty{}}
	m.terms["nil"] = nil

	m.CloseAll()
	if len(persisted) != 1 || !reflect.DeepEqual(persisted[0], []string{"session-a", "session-b"}) {
		t.Fatalf("persisted snapshots = %v", persisted)
	}

	// A reader finishing after CloseAll must not write the now-empty manager
	// state over the shutdown snapshot.
	m.finishRead("session-a", first)
	if len(persisted) != 1 {
		t.Fatalf("reader teardown persisted an extra snapshot: %v", persisted)
	}
}

func TestCloseAllNativeReferencesOnlyPersistSurvivingOriginalTerminals(t *testing.T) {
	var snapshots [][]string
	m := NewManagerWithStart(Callbacks{}, func(ids []string) error { snapshots = append(snapshots, ids); return nil }, nil)
	key := "antigravity:01900000-0000-7000-8000-000000000001"
	m.terms["new-antigravity-live"] = &ptyRef{pty: &fakePty{}}
	m.terms["new-antigravity-exited"] = &ptyRef{pty: &fakePty{}, closed: true}
	m.terms["new-antigravity-killed"] = &ptyRef{pty: &fakePty{}}
	m.persistIDByToken["new-antigravity-live"] = ""
	m.persistIDByToken["new-antigravity-killed"] = ""
	m.Kill("new-antigravity-killed")
	m.CloseAllWithOptions(CloseAllOptions{ExtraBindings: map[string]string{
		"new-antigravity-live": key, "new-antigravity-exited": key, "new-antigravity-killed": key,
		"new-antigravity-never-started": key,
	}})
	if !reflect.DeepEqual(snapshots[len(snapshots)-1], []string{key}) {
		t.Fatal("closed or missing terminal revived", snapshots)
	}
	count := len(snapshots)
	m.CloseAllWithOptions(CloseAllOptions{})
	if len(snapshots) != count {
		t.Fatal("repeated shutdown overwrote the restore snapshot", snapshots)
	}
}

func TestDecodeInputRejectsInvalidBase64(t *testing.T) {
	if _, err := DecodeInput("!"); err == nil {
		t.Fatal("expected invalid input error")
	}
}

func TestIdentityTicketRejectsReplacementAndIgnoresInputRevision(t *testing.T) {
	m := NewManagerWithStart(Callbacks{}, nil, func(string, string, int, int, []string) (Pty, error) { return &fakePty{read: make(chan struct{})}, nil })
	defer m.CloseAll()
	if err := m.StartUnboundWithOptions("runtime", "fixture", "", nil, nil); err != nil {
		t.Fatal(err)
	}
	old, _ := m.CaptureIdentity("runtime")
	m.Write("runtime", []byte("manual typing must not invalidate identity proof"))
	if !m.IdentityCurrent(old) {
		t.Fatal("input edits invalidated the terminal identity ticket")
	}
	if err := m.StartUnboundWithOptions("runtime", "replacement", "", nil, nil); err != nil {
		t.Fatal(err)
	}
	guarded := false
	applied, err := m.ChangeIdentity(old, "old-identity", true, func() (func(), bool) { guarded = true; return nil, true })
	if applied || err != nil || guarded {
		t.Fatal("replacement accepted the old ticket", applied, err, guarded)
	}
	current, _ := m.CaptureIdentity("runtime")
	if current == old {
		t.Fatal("replacement reused identity ticket")
	}
	if applied, err = m.ChangeIdentity(current, "current-identity", true, nil); !applied || err != nil || !m.IdentityBound(current, "current-identity") {
		t.Fatal(applied, err)
	}
}

func TestConditionalIdentityBindingSuppressesConflictsAndRetainsDirtyTarget(t *testing.T) {
	var fail atomic.Bool
	diskFailure := errors.New("synthetic persist failure")
	m := NewManagerWithStart(Callbacks{}, func([]string) error {
		if fail.Load() {
			return diskFailure
		}
		return nil
	}, func(string, string, int, int, []string) (Pty, error) { return &fakePty{read: make(chan struct{})}, nil })
	defer m.CloseAll()
	if err := m.Start("runtime", "fixture", ""); err != nil {
		t.Fatal(err)
	}
	if err := m.StartUnboundWithOptions("other", "fixture", "", nil, nil); err != nil {
		t.Fatal(err)
	}
	ticket, _ := m.CaptureIdentity("runtime")
	if !m.IsSession("runtime", "runtime") || m.IdentityBound(ticket, "runtime") {
		t.Fatal("implicit token fallback became confirmation")
	}
	if _, err := m.ChangeIdentity(ticket, "old-identity", true, nil); err != nil {
		t.Fatal(err)
	}
	if err := m.BindIdentity("other", "claimed-identity", true); err != nil {
		t.Fatal(err)
	}
	if _, err := m.ChangeIdentity(ticket, "claimed-identity", true, nil); err == nil {
		t.Fatal("duplicate identity accepted")
	}
	if m.IsSession("runtime", "old-identity") || !reflect.DeepEqual(m.OpenIDs(), []string{"claimed-identity"}) {
		t.Fatal("conflict kept old restore authority", m.OpenIDs())
	}
	fail.Store(true)
	if _, err := m.ChangeIdentity(ticket, "desired-identity", true, nil); !errors.Is(err, diskFailure) {
		t.Fatal(err)
	}
	if !m.IsSession("runtime", "desired-identity") || m.IdentityBound(ticket, "desired-identity") {
		t.Fatal("failed persist lost its desired retry or claimed success")
	}
	fail.Store(false)
	if _, err := m.ChangeIdentity(ticket, "desired-identity", true, nil); err != nil || !m.IdentityBound(ticket, "desired-identity") {
		t.Fatal("retry failed", err)
	}
}

type waitingFakePty struct {
	fakePty
	chunks   chan []byte
	exitRes  chan waitResult
	waitDone chan struct{}
}

type waitResult struct {
	info ExitInfo
	err  error
}

func (p *waitingFakePty) Read(buf []byte) (int, error) {
	if p.chunks != nil {
		select {
		case data, ok := <-p.chunks:
			if ok {
				n := copy(buf, data)
				return n, nil
			}
		case <-p.read:
			return 0, io.EOF
		}
	}
	return p.fakePty.Read(buf)
}

func (p *waitingFakePty) WaitExit(ctx context.Context) (ExitInfo, error) {
	defer func() {
		if p.waitDone != nil {
			closeOnce(p.waitDone)
		}
	}()
	select {
	case res := <-p.exitRes:
		return res.info, res.err
	case <-ctx.Done():
		return ExitInfo{}, ctx.Err()
	}
}

func TestNaturalExitViaProcessWaiterReportsCodeDrainsDataAndCleansUpOnce(t *testing.T) {
	const accessViolation uint32 = 0xC0000005
	p := &waitingFakePty{
		fakePty:  fakePty{read: make(chan struct{})},
		chunks:   make(chan []byte, 4),
		exitRes:  make(chan waitResult, 1),
		waitDone: make(chan struct{}),
	}
	var dataMu sync.Mutex
	var received string
	type exitEvent struct {
		token string
		info  ExitInfo
	}
	exits := make(chan exitEvent, 2)
	var cleanup atomic.Int32
	m := NewManagerWithStart(Callbacks{
		Data: func(_ string, b64 string) {
			raw, _ := base64.StdEncoding.DecodeString(b64)
			dataMu.Lock()
			received += string(raw)
			dataMu.Unlock()
		},
		Exit: func(token string, info ExitInfo) {
			exits <- exitEvent{token: token, info: info}
		},
	}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })
	m.drainQuiet = 20 * time.Millisecond
	m.drainMax = 100 * time.Millisecond

	if err := m.StartWithOptions("ag-session", "fixture", ".", nil, func() { cleanup.Add(1) }); err != nil {
		t.Fatal(err)
	}
	p.chunks <- []byte("before-crash\n")
	p.exitRes <- waitResult{info: ExitInfo{Code: accessViolation, HasCode: true}}
	// Trailing bytes delivered right after process exit must still reach Data.
	p.chunks <- []byte("last-line\n")

	select {
	case got := <-exits:
		if got.token != "ag-session" || !got.info.HasCode || got.info.Code != accessViolation || got.info.Killed {
			t.Fatalf("exit event = %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("natural exit callback did not fire")
	}
	if m.IsRunning("ag-session") {
		t.Fatal("exited terminal still marked running")
	}
	if cleanup.Load() != 1 || p.closeCount() != 1 {
		t.Fatalf("cleanup=%d close=%d, want 1 each", cleanup.Load(), p.closeCount())
	}
	dataMu.Lock()
	gotData := received
	dataMu.Unlock()
	if gotData != "before-crash\nlast-line\n" {
		t.Fatalf("received data = %q", gotData)
	}
	select {
	case extra := <-exits:
		t.Fatalf("unexpected duplicate exit: %+v", extra)
	case <-time.After(40 * time.Millisecond):
	}
}

func TestNaturalExitHandlesCode259UnknownCodeAndWaiterFailure(t *testing.T) {
	cases := []struct {
		name     string
		res      waitResult
		wantInfo ExitInfo
	}{
		{
			name:     "exit-code-259",
			res:      waitResult{info: ExitInfo{Code: 259, HasCode: true}},
			wantInfo: ExitInfo{Code: 259, HasCode: true},
		},
		{
			name:     "unknown-exit-code",
			res:      waitResult{info: ExitInfo{HasCode: false}},
			wantInfo: ExitInfo{HasCode: false},
		},
		{
			name:     "waiter-observation-error-fails-closed",
			res:      waitResult{err: errors.New("process handle unavailable")},
			wantInfo: ExitInfo{HasCode: false},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := &waitingFakePty{
				fakePty:  fakePty{read: make(chan struct{})},
				exitRes:  make(chan waitResult, 1),
				waitDone: make(chan struct{}),
			}
			exits := make(chan ExitInfo, 2)
			var cleanup atomic.Int32
			m := NewManagerWithStart(Callbacks{
				Exit: func(_ string, info ExitInfo) { exits <- info },
			}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })
			m.drainQuiet = 5 * time.Millisecond
			m.drainMax = 20 * time.Millisecond

			if err := m.StartWithOptions(tc.name, "fixture", ".", nil, func() { cleanup.Add(1) }); err != nil {
				t.Fatal(err)
			}
			p.exitRes <- tc.res

			select {
			case got := <-exits:
				if got != tc.wantInfo {
					t.Fatalf("exit info = %+v, want %+v", got, tc.wantInfo)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("exit callback did not fire")
			}
			if m.IsRunning(tc.name) || len(m.OpenIDs()) != 0 {
				t.Fatalf("terminal remained active after exit: running=%t open=%v", m.IsRunning(tc.name), m.OpenIDs())
			}
			if cleanup.Load() != 1 || p.closeCount() != 1 {
				t.Fatalf("cleanup=%d close=%d, want 1 each", cleanup.Load(), p.closeCount())
			}
			select {
			case extra := <-exits:
				t.Fatalf("unexpected duplicate exit: %+v", extra)
			case <-time.After(30 * time.Millisecond):
			}
		})
	}
}

func TestCloseAllDuringDrainExcludesNaturallyExitedSession(t *testing.T) {
	for _, saveFirst := range []bool{false, true} {
		name := "save-after"
		if saveFirst {
			name = "save-first"
		}
		t.Run(name, func(t *testing.T) {
			p := &waitingFakePty{
				fakePty:  fakePty{read: make(chan struct{})},
				exitRes:  make(chan waitResult, 1),
				waitDone: make(chan struct{}),
			}
			var mu sync.Mutex
			var snapshots [][]string
			m := NewManagerWithStart(Callbacks{}, func(ids []string) error {
				mu.Lock()
				snapshots = append(snapshots, append([]string(nil), ids...))
				mu.Unlock()
				return nil
			}, func(string, string, int, int, []string) (Pty, error) { return p, nil })
			m.drainQuiet = 500 * time.Millisecond
			m.drainMax = 2 * time.Second

			if err := m.Start("fixture", "cmd", "."); err != nil {
				t.Fatal(err)
			}
			p.exitRes <- waitResult{info: ExitInfo{Code: 42, HasCode: true}}

			deadline := time.Now().Add(time.Second)
			for m.IsRunning("fixture") {
				if time.Now().After(deadline) {
					t.Fatal("natural exit was not excluded from IsRunning during drain")
				}
				time.Sleep(time.Millisecond)
			}
			if got := m.OpenIDs(); len(got) != 0 {
				t.Fatalf("OpenIDs during drain = %v, want empty", got)
			}
			if p.closeCount() != 0 {
				t.Fatalf("PTY closed before CloseAllWithOptions during drain: closeCount=%d", p.closeCount())
			}

			if err := m.CloseAllWithOptions(CloseAllOptions{SaveFirst: saveFirst}); err != nil {
				t.Fatal(err)
			}
			if p.closeCount() != 1 {
				t.Fatalf("PTY closeCount after CloseAllWithOptions = %d, want 1", p.closeCount())
			}
			mu.Lock()
			last := snapshots[len(snapshots)-1]
			mu.Unlock()
			if len(last) != 0 {
				t.Fatalf("last persisted restore snapshot = %v, want empty", last)
			}
		})
	}
}

func TestReaderEOFAwaitsProcessWaiterForExitCode(t *testing.T) {
	p := &waitingFakePty{
		fakePty:  fakePty{read: make(chan struct{})},
		exitRes:  make(chan waitResult, 1),
		waitDone: make(chan struct{}),
	}
	exits := make(chan ExitInfo, 1)
	m := NewManagerWithStart(Callbacks{
		Exit: func(_ string, info ExitInfo) { exits <- info },
	}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })
	m.drainQuiet = 10 * time.Millisecond
	m.drainMax = 50 * time.Millisecond

	if err := m.Start("eof-first", "fixture", "."); err != nil {
		t.Fatal(err)
	}
	m.mu.Lock()
	readDone := m.terms["eof-first"].readDone
	m.mu.Unlock()
	close(p.read)
	select {
	case <-readDone:
	case <-time.After(time.Second):
		t.Fatal("readLoop did not reach EOF")
	}
	p.exitRes <- waitResult{info: ExitInfo{Code: 42, HasCode: true}}

	select {
	case info := <-exits:
		if !info.HasCode || info.Code != 42 || info.Killed {
			t.Fatalf("exit info = %+v, want code 42", info)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("exit callback did not arrive")
	}
}

func TestKillCancelsProcessWaiterImmediatelyAndMarksKilled(t *testing.T) {
	p := &waitingFakePty{
		fakePty:  fakePty{read: make(chan struct{})},
		exitRes:  make(chan waitResult, 1),
		waitDone: make(chan struct{}),
	}
	exits := make(chan ExitInfo, 2)
	m := NewManagerWithStart(Callbacks{
		Exit: func(_ string, info ExitInfo) { exits <- info },
	}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })
	m.drainQuiet = 200 * time.Millisecond
	m.drainMax = time.Second

	if err := m.Start("kill-me", "fixture", "."); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	m.Kill("kill-me")
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("Kill blocked waiting on exit waiter: %v", elapsed)
	}
	select {
	case <-p.waitDone:
	case <-time.After(time.Second):
		t.Fatal("waiter goroutine did not exit on Kill")
	}
	select {
	case info := <-exits:
		if !info.Killed || info.HasCode {
			t.Fatalf("Kill exit info = %+v, want Killed=true HasCode=false", info)
		}
	case <-time.After(time.Second):
		t.Fatal("Kill did not emit exit")
	}
	select {
	case extra := <-exits:
		t.Fatalf("unexpected duplicate exit after Kill: %+v", extra)
	case <-time.After(40 * time.Millisecond):
	}
}

func TestManagerDirTracksAliveWorkspaceDirectory(t *testing.T) {
	p := &waitingFakePty{
		fakePty:  fakePty{read: make(chan struct{})},
		exitRes:  make(chan waitResult, 1),
		waitDone: make(chan struct{}),
	}
	m := NewManagerWithStart(Callbacks{}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })
	m.drainQuiet = 5 * time.Millisecond
	m.drainMax = 20 * time.Millisecond

	if dir, ok := m.Dir("missing"); ok || dir != "" {
		t.Fatalf("Dir(missing) = %q, %t", dir, ok)
	}
	wantDir := `D:\work\target-project`
	if err := m.Start("live-token", "fixture", wantDir); err != nil {
		t.Fatal(err)
	}
	if dir, ok := m.Dir("live-token"); !ok || dir != wantDir {
		t.Fatalf("Dir(live-token) = %q, %t; want %q, true", dir, ok, wantDir)
	}
	// Natural exit must exclude the terminal from Dir immediately (including during drain).
	p.exitRes <- waitResult{info: ExitInfo{Code: 0, HasCode: true}}
	deadline := time.Now().Add(time.Second)
	for {
		if _, ok := m.Dir("live-token"); !ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Dir remained true after natural exit")
		}
		time.Sleep(time.Millisecond)
	}

	p2 := &fakePty{read: make(chan struct{})}
	m2 := NewManagerWithStart(Callbacks{}, nil, func(string, string, int, int, []string) (Pty, error) { return p2, nil })
	if err := m2.Start("kill-token", "fixture", wantDir); err != nil {
		t.Fatal(err)
	}
	if dir, ok := m2.Dir("kill-token"); !ok || dir != wantDir {
		t.Fatalf("Dir(kill-token) = %q, %t", dir, ok)
	}
	m2.Kill("kill-token")
	if dir, ok := m2.Dir("kill-token"); ok || dir != "" {
		t.Fatalf("Dir(kill-token) after Kill = %q, %t", dir, ok)
	}
}
