package app

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	claudeprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/claude"
	codexprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/codex"
	"github.com/gp-alex-chen/claude-session-manager/internal/session"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

type projectionRestorableFixture struct {
	*codexprovider.Adapter
	queries atomic.Int32
}

func (p *projectionRestorableFixture) Status(context.Context) ([]agent.AgentInfo, error) {
	return []agent.AgentInfo{{SessionID: "01900000-0000-7000-8000-000000000001", RuntimeToken: "new-codex-projection", State: "idle"}}, nil
}
func (p *projectionRestorableFixture) RestorableSessions(context.Context, bool) ([]string, error) {
	p.queries.Add(1)
	return nil, nil
}
func TestAgentProjectionNeverQueriesRestorableHistory(t *testing.T) {
	a, _, _, _ := testApp(t)
	a.providers = provider.NewRegistry()
	p := &projectionRestorableFixture{Adapter: codexprovider.New(nil)}
	if err := a.providers.Register(p); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a.lifecycle.ctx = ctx
	a.lifecycle.watcher = agent.NewWatcher(nil)
	_ = a.GetAgents()
	if got := p.queries.Load(); got != 0 {
		t.Fatalf("pure status projection queried native history %d times", got)
	}
}

func (p *projectionRestorableFixture) Snapshot(ctx context.Context) ([]agent.AgentInfo, error) {
	return p.Status(ctx)
}

type reconcileNativeFixture struct {
	a              *App
	live           *codexprovider.Live
	client, server func([]byte)
	token, dir     string
	sequence       int
}

func newReconcileNativeFixture(t *testing.T, history provider.HistoryProvider) *reconcileNativeFixture {
	t.Helper()
	a, store, _, dir := testApp(t)
	fixture := &reconcileNativeFixture{a: a, dir: dir}
	fixture.live = codexprovider.NewLive(codexprovider.New(history), func(_ context.Context, _ string, client, server func([]byte), _ func()) (provider.LaunchSpec, error) {
		fixture.client, fixture.server = client, server
		return provider.LaunchSpec{Command: "codex", Close: func() {}}, nil
	}, a.signalProviderUpdate)
	a.providers = provider.NewRegistry()
	_ = a.providers.Register(fixture.live)
	a.lookPath = func(string) (string, error) { return "codex.exe", nil }
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	token, err := a.StartNewAgent("codex", dir)
	if err != nil {
		t.Fatal(err)
	}
	fixture.token = token
	t.Cleanup(a.terms.CloseAll)
	return fixture
}
func (f *reconcileNativeFixture) identity(id string) {
	f.sequence++
	f.client([]byte(fmt.Sprintf(`{"id":%d,"method":"thread/start","params":{}}`, f.sequence)))
	f.server([]byte(fmt.Sprintf(`{"id":%d,"result":{"thread":{"id":%q,"status":{"type":"idle"}}}}`, f.sequence, id)))
}
func (f *reconcileNativeFixture) assertUnbound(t *testing.T) {
	t.Helper()
	if ids := f.a.GetOpenSessions(); len(ids) != 0 {
		t.Fatal("unconfirmed runtime became restorable", ids)
	}
	for _, row := range f.a.GetAgents() {
		if row.Restorable {
			t.Fatal("stale proof was projected as restorable", row)
		}
	}
}
func TestReconcileBlockedHistoryLeavesProjectionAndTerminalOperationsFree(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		entered, release := make(chan struct{}), make(chan struct{})
		id := "01900000-0000-7000-8000-000000000001"
		f := newReconcileNativeFixture(t, codexHistoryFunc(func(context.Context) ([]provider.Session, error) {
			close(entered)
			<-release
			return []provider.Session{{Ref: provider.SessionRef{Provider: provider.Codex, ID: id}}}, nil
		}))
		defer f.a.terms.CloseAll()
		f.identity(id)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		f.a.lifecycle.ctx = ctx
		f.a.lifecycle.watcher = agent.NewWatcher(nil)
		emitted := make(chan struct{}, 1)
		f.a.emitEventFn = func(_ context.Context, name string, args ...interface{}) {
			if name == "agents:update" && len(args) == 1 {
				emitted <- struct{}{}
			}
		}
		reconciled := make(chan struct{})
		go func() { f.a.reconcileRestorableIdentities(ctx, false); close(reconciled) }()
		<-entered
		projected, closed := make(chan struct{}), make(chan struct{})
		go func() { f.a.GetAgents(); close(projected) }()
		go f.a.emitAgentUpdate(ctx)
		go func() { f.a.launch.mu.Lock(); f.a.TermKill(f.token); f.a.launch.mu.Unlock(); close(closed) }()
		synctest.Wait()
		for name, ch := range map[string]<-chan struct{}{"projection": projected, "push": emitted, "terminal close": closed} {
			select {
			case <-ch:
			default:
				close(release)
				<-reconciled
				t.Fatal(name + " waited for history I/O")
			}
		}
		close(release)
		<-reconciled
		f.assertUnbound(t)
	})
}
func TestReconcileRejectsIdentityABAAndTerminalReplacement(t *testing.T) {
	for _, mode := range []string{"identity-ABA", "terminal-replacement", "lifecycle-replacement"} {
		t.Run(mode, func(t *testing.T) {
			entered, release := make(chan struct{}), make(chan struct{})
			var reads atomic.Int32
			first := "01900000-0000-7000-8000-000000000001"
			second := "01900000-0000-7000-8000-000000000002"
			f := newReconcileNativeFixture(t, codexHistoryFunc(func(context.Context) ([]provider.Session, error) {
				if reads.Add(1) == 1 {
					close(entered)
					<-release
				}
				return []provider.Session{{Ref: provider.SessionRef{Provider: provider.Codex, ID: first}}, {Ref: provider.SessionRef{Provider: provider.Codex, ID: second}}}, nil
			}))
			f.identity(first)
			oldState := f.a.identityState()
			done := make(chan struct{})
			go func() { f.a.reconcileIdentities(context.Background(), oldState, false); close(done) }()
			<-entered
			switch mode {
			case "identity-ABA":
				f.identity(second)
				f.identity(first)
			case "terminal-replacement":
				if err := f.a.startAgentPTY(f.token, provider.Codex, nil, f.dir); err != nil {
					t.Fatal(err)
				}
				f.identity(first)
			case "lifecycle-replacement":
				f.a.lifecycle.mu.Lock()
				f.a.lifecycle.id++
				f.a.lifecycle.ctx = context.Background()
				generation := f.a.lifecycle.id
				f.a.lifecycle.mu.Unlock()
				f.a.identities.reset(generation)
			}
			close(release)
			<-done
			f.assertUnbound(t)
			f.a.reconcileRestorableIdentities(context.Background(), true)
			if got := f.a.GetOpenSessions(); !reflect.DeepEqual(got, []string{"codex:" + first}) {
				t.Fatal("fresh proof did not recover", got)
			}
			rows := f.a.GetAgents()
			if len(rows) != 1 || !rows[0].Restorable {
				t.Fatal("successful binding was not projected", rows)
			}
		})
	}
}

type scriptedReconcileLive struct {
	*codexprovider.Live
	calls atomic.Int32
	read  func(context.Context, bool) ([]string, error)
}

func (p *scriptedReconcileLive) RestorableSessions(ctx context.Context, force bool) ([]string, error) {
	p.calls.Add(1)
	return p.read(ctx, force)
}
func installScriptedReconcile(f *reconcileNativeFixture, read func(context.Context, bool) ([]string, error)) *scriptedReconcileLive {
	p := &scriptedReconcileLive{Live: f.live, read: read}
	f.a.providers = provider.NewRegistry()
	_ = f.a.providers.Register(p)
	return p
}
func TestReconcilePreservesConfirmedIDsWithCatalogErrorAndRetriesOnlyPending(t *testing.T) {
	id := "01900000-0000-7000-8000-000000000001"
	f := newReconcileNativeFixture(t, nil)
	f.identity(id)
	var fail atomic.Bool
	fail.Store(true)
	p := installScriptedReconcile(f, func(context.Context, bool) ([]string, error) {
		if fail.Load() {
			return []string{id}, errors.New("synthetic native catalog save failure")
		}
		return []string{id}, nil
	})
	f.a.reconcileRestorableIdentities(context.Background(), false)
	if got := f.a.GetOpenSessions(); !reflect.DeepEqual(got, []string{"codex:" + id}) {
		t.Fatal("partial error discarded confirmed identity", got)
	}
	if rows := f.a.GetAgents(); len(rows) != 1 || !rows[0].Restorable {
		t.Fatal("catalog error revoked a successful binding", rows)
	}
	f.a.reconcileRestorableIdentities(context.Background(), false)
	if p.calls.Load() != 2 {
		t.Fatal("catalog retry was forgotten after binding", p.calls.Load())
	}
	fail.Store(false)
	f.a.reconcileRestorableIdentities(context.Background(), false)
	for range 5 {
		f.a.GetAgents()
		f.a.reconcileRestorableIdentities(context.Background(), false)
	}
	if p.calls.Load() != 3 {
		t.Fatal("idle bound runtime queried native metadata", p.calls.Load())
	}
	fail.Store(true)
	f.a.Shutdown(context.Background())
	if got := f.a.GetOpenSessions(); !reflect.DeepEqual(got, []string{"codex:" + id}) {
		t.Fatal("shutdown lost confirmed identity accompanying an error", got)
	}
}
func TestReconcileConflictSuppressesOldIdentityAndKeepsPending(t *testing.T) {
	first := "01900000-0000-7000-8000-000000000001"
	second := "01900000-0000-7000-8000-000000000002"
	f := newReconcileNativeFixture(t, nil)
	installScriptedReconcile(f, func(context.Context, bool) ([]string, error) { return []string{first, second}, nil })
	f.identity(first)
	f.a.reconcileRestorableIdentities(context.Background(), false)
	if err := f.a.terms.StartUnboundWithOptions("other", "fixture", f.dir, nil, nil); err != nil {
		t.Fatal(err)
	}
	if err := f.a.terms.BindIdentity("other", "codex:"+second, true); err != nil {
		t.Fatal(err)
	}
	f.identity(second)
	f.a.reconcileRestorableIdentities(context.Background(), false)
	if f.a.terms.IsSession(f.token, "codex:"+first) {
		t.Fatal("binding conflict preserved the old thread")
	}
	rows := f.a.GetAgents()
	if len(rows) != 1 || rows[0].Restorable {
		t.Fatal("conflict claimed restore authority", rows)
	}
	if got := f.a.GetOpenSessions(); !reflect.DeepEqual(got, []string{"codex:" + second}) {
		t.Fatal("conflict persisted stale identity", got)
	}
	f.a.terms.Kill("other")
	f.a.reconcileRestorableIdentities(context.Background(), false)
	rows = f.a.GetAgents()
	if len(rows) != 1 || !rows[0].Restorable {
		t.Fatal("conflict was not retried", rows)
	}
}
func TestReconcilePendingRetryStopsAfterConfirmationAndCoalescesWake(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "01900000-0000-7000-8000-000000000001"
		f := newReconcileNativeFixture(t, nil)
		defer f.a.terms.CloseAll()
		f.identity(id)
		var confirmed atomic.Bool
		p := installScriptedReconcile(f, func(context.Context, bool) ([]string, error) {
			if confirmed.Load() {
				return []string{id}, nil
			}
			return nil, nil
		})
		s := f.a.identityState()
		for range 20 {
			f.a.identities.signal()
		}
		if len(s.wake) != 1 {
			t.Fatal("wake did not coalesce")
		}
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		defer func() { cancel(); <-done }()
		go func() { f.a.runIdentityReconciler(ctx, s); close(done) }()
		synctest.Wait()
		if p.calls.Load() != 1 {
			t.Fatal("unexpected initial reconciliation count", p.calls.Load())
		}
		confirmed.Store(true)
		<-time.After(time.Second)
		synctest.Wait()
		if p.calls.Load() != 2 {
			t.Fatal("pending identity was not retried", p.calls.Load())
		}
		<-time.After(5 * time.Second)
		synctest.Wait()
		if p.calls.Load() != 2 {
			t.Fatal("confirmed identity retained a retry timer", p.calls.Load())
		}
	})
}
func TestReconcileIgnoredCancellationKeepsOneSourceQuery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "01900000-0000-7000-8000-000000000001"
		f := newReconcileNativeFixture(t, nil)
		defer f.a.terms.CloseAll()
		f.identity(id)
		release := make(chan struct{})
		p := installScriptedReconcile(f, func(context.Context, bool) ([]string, error) { <-release; return []string{id}, nil })
		s := f.a.identityState()
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { f.a.runIdentityReconciler(ctx, s); close(done) }()
		f.a.identities.signal()
		<-time.After(12 * time.Second)
		synctest.Wait()
		if p.calls.Load() != 1 {
			t.Fatal("retry accumulated abandoned source goroutines", p.calls.Load())
		}
		cancel()
		<-done
		close(release)
		synctest.Wait()
		f.assertUnbound(t)
	})
}
func TestIdleAgentProjectionAndReconcileHaveNoStoreOrFirstFetchDependency(t *testing.T) {
	a, _, _, _ := testApp(t)
	a.store = nil // Idle memory delivery must not need a review document at all.
	if a.lifecycle.watcher != nil {
		t.Fatal("fixture already initialized watcher")
	}
	for range 3 {
		if rows := a.GetAgents(); len(rows) != 0 {
			t.Fatal(rows)
		}
		a.reconcileRestorableIdentities(context.Background(), false)
	}
	if a.lifecycle.watcher != nil {
		t.Fatal("getter initialized/fetched Claude CLI")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a.lifecycle.ctx = ctx
	a.lifecycle.watcher = agent.NewWatcher(nil)
	pushed := 0
	a.emitEventFn = func(_ context.Context, name string, args ...interface{}) {
		pushed++
		if name != "agents:update" || len(args) != 1 {
			t.Fatal(name, args)
		}
		list, ok := args[0].([]agent.AgentInfo)
		if !ok || list == nil || len(list) != 0 {
			t.Fatal(args)
		}
	}
	for range 3 {
		a.emitAgentUpdate(ctx)
	}
	if pushed != 3 {
		t.Fatal("idle snapshots were not delivered", pushed)
	}
}
func TestClaudeReviewUpdateUsesFinalSaveFirstCapture(t *testing.T) {
	a, store, _, root := testApp(t)
	a.lookPath = func(string) (string, error) { return "claude.exe", nil }
	var fail atomic.Bool
	diskFailure := errors.New("synthetic save-first failure")
	var saves [][]string
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, func(ids []string) error {
		saves = append(saves, append([]string(nil), ids...))
		if fail.Load() {
			return diskFailure
		}
		return store.SaveOpen(ids)
	}, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	defer a.terms.CloseAll()
	rec, err := a.StartReviewSession(ReviewRequest{ParentID: "01900000-0000-7000-8000-000000000099", Dir: root, Provider: "claude", Requirement: "isolated review"})
	if err != nil {
		t.Fatal(err)
	}
	p, _ := a.providers.Lookup(provider.Claude)
	p.(*claudeprovider.Adapter).History = func() ([]*session.Session, error) { return []*session.Session{{ID: rec.ChildID, Dir: root}}, nil }
	fail.Store(true)
	before := len(saves)
	if err := a.applyDownloadedUpdate("fixture", func(string, bool) error { return nil }, nil); !errors.Is(err, diskFailure) {
		t.Fatal(err)
	}
	if len(saves) != before+2 || !reflect.DeepEqual(saves[before], []string{rec.ChildID}) {
		t.Fatal("ordinary binding persisted before final capture", saves[before:])
	}
	if !a.terms.IsRunning(rec.RuntimeToken) || a.terms.IsSession(rec.RuntimeToken, rec.ChildID) || len(a.GetOpenSessions()) != 0 {
		t.Fatal("failed update changed live restore authority")
	}
	if len(a.identityState().wake) != 1 {
		t.Fatal("failed update did not wake pending reconciliation")
	}
	fail.Store(false)
	if err := a.applyDownloadedUpdate("fixture", func(string, bool) error { return nil }, nil); err != nil {
		t.Fatal(err)
	}
	restarted := NewAppWithStore(store)
	if got := restarted.GetOpenSessions(); !reflect.DeepEqual(got, []string{rec.ChildID}) {
		t.Fatal("final review confirmation was not restored", got)
	}
	restarted.lookPath = a.lookPath
	var command string
	restarted.launch.startPTYFn = func(_, cmd, _ string) error { command = cmd; return nil }
	if _, err := restarted.StartSession(rec.ChildID, root); err != nil || !strings.Contains(command, "-r "+rec.ChildID) {
		t.Fatal("confirmed review did not resume", command, err)
	}
}

func TestClaudePendingReviewRequiresExactDirectoryAndExactTerminal(t *testing.T) {
	a, store, _, root := testApp(t)
	a.lookPath = func(string) (string, error) { return "claude.exe", nil }
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	defer a.terms.CloseAll()
	rec, err := a.StartReviewSession(ReviewRequest{ParentID: "01900000-0000-7000-8000-000000000099", Dir: root, Provider: "claude", Requirement: "exact history fixture"})
	if err != nil {
		t.Fatal(err)
	}
	p, _ := a.providers.Lookup(provider.Claude)
	source := p.(*claudeprovider.Adapter)
	source.History = func() ([]*session.Session, error) {
		return []*session.Session{{ID: rec.ChildID, Dir: t.TempDir()}}, nil
	}
	a.reconcileRestorableIdentities(context.Background(), false)
	if len(a.GetOpenSessions()) != 0 {
		t.Fatal("same UUID in another directory authorized restore")
	}
	entered, release := make(chan struct{}), make(chan struct{})
	source.History = func() ([]*session.Session, error) {
		close(entered)
		<-release
		return []*session.Session{{ID: rec.ChildID, Dir: root}}, nil
	}
	done := make(chan struct{})
	go func() { a.reconcileRestorableIdentities(context.Background(), false); close(done) }()
	<-entered
	if err := a.terms.StartUnboundWithOptions(rec.RuntimeToken, "unrelated replacement", root, nil, nil); err != nil {
		t.Fatal(err)
	}
	close(release)
	<-done
	if len(a.GetOpenSessions()) != 0 || len(a.pendingClaudeIdentities(a.identityState())) != 0 {
		t.Fatal("late Claude confirmation bound a replacement terminal")
	}
}
func TestForceReconcileCancelsOrdinaryPassAndRetainsFinalConfirmation(t *testing.T) {
	id := "01900000-0000-7000-8000-000000000001"
	f := newReconcileNativeFixture(t, nil)
	f.identity(id)
	entered := make(chan struct{})
	var calls atomic.Int32
	installScriptedReconcile(f, func(ctx context.Context, force bool) ([]string, error) {
		if calls.Add(1) == 1 {
			close(entered)
			<-ctx.Done()
			return nil, ctx.Err()
		}
		if !force {
			t.Error("final confirmation did not force history")
		}
		return []string{id}, nil
	})
	state := f.a.identityState()
	ordinary := make(chan struct{})
	go func() { f.a.reconcileIdentities(context.Background(), state, false); close(ordinary) }()
	<-entered
	f.a.lifecycle.mu.Lock()
	f.a.lifecycle.stopping = true
	f.a.lifecycle.mu.Unlock()
	f.a.reconcileIdentities(context.Background(), state, true)
	<-ordinary
	if calls.Load() != 2 || !reflect.DeepEqual(f.a.GetOpenSessions(), []string{"codex:" + id}) {
		t.Fatal("force barrier lost final identity after cancel", calls.Load(), f.a.GetOpenSessions())
	}
}
func TestForceReconcileKeepsCodexResultWhenClaudeSourceReachesDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "01900000-0000-7000-8000-000000000001"
		f := newReconcileNativeFixture(t, nil)
		defer f.a.terms.CloseAll()
		f.identity(id)
		installScriptedReconcile(f, func(context.Context, bool) ([]string, error) { return []string{id}, nil })
		release := make(chan struct{})
		defer close(release)
		source := &claudeprovider.Adapter{History: func() ([]*session.Session, error) { <-release; return nil, nil }, GetStatus: func(context.Context) []agent.AgentInfo { return nil }}
		if err := f.a.providers.Register(source); err != nil {
			t.Fatal(err)
		}
		rec, err := f.a.StartReviewSession(ReviewRequest{ParentID: "01900000-0000-7000-8000-000000000099", Dir: f.dir, Provider: "claude", Requirement: "independent final query"})
		if err != nil {
			t.Fatal(err)
		}
		f.a.reconcileRestorableIdentities(context.Background(), true)
		if got := f.a.GetOpenSessions(); !reflect.DeepEqual(got, []string{"codex:" + id}) {
			t.Fatal("slow Claude source discarded completed Codex result", got)
		}
		if f.a.terms.IsSession(rec.RuntimeToken, rec.ChildID) {
			t.Fatal("timed-out Claude source acquired restore authority")
		}
	})
}
func TestCodexSuccessfulLaunchKicksAfterEarlyIdentityBeforePTYRegistration(t *testing.T) {
	a, store, _, root := testApp(t)
	state := a.identityState()
	id := "01900000-0000-7000-8000-000000000001"
	live := codexprovider.NewLive(codexprovider.New(fakeCodexHistory{sessions: []provider.Session{{Ref: provider.SessionRef{Provider: provider.Codex, ID: id}, Dir: root}}}), func(_ context.Context, _ string, client, server func([]byte), _ func()) (provider.LaunchSpec, error) {
		client([]byte(`{"id":1,"method":"thread/start","params":{}}`))
		server([]byte(`{"id":1,"result":{"thread":{"id":"` + id + `","status":{"type":"idle"}}}}`))
		return provider.LaunchSpec{Command: "codex", Close: func() {}}, nil
	}, a.signalProviderUpdate)
	a.providers = provider.NewRegistry()
	_ = a.providers.Register(live)
	a.lookPath = func(string) (string, error) { return "codex.exe", nil }
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) {
		// Model a worker consuming the early wake before Manager can publish PTY.
		select {
		case <-state.wake:
		default:
			t.Error("early native identity did not wake reconciliation")
		}
		return newShutdownPty(), nil
	})
	defer a.terms.CloseAll()
	if _, err := a.StartNewAgent("codex", root); err != nil {
		t.Fatal(err)
	}
	if got := a.GetOpenSessions(); !reflect.DeepEqual(got, []string{"codex:" + id}) {
		t.Fatalf("early confirmed identity was not reconciled before launch returned: %v", got)
	}
	if len(state.wake) != 1 {
		t.Fatal("successful PTY registration did not restore the consumed wake")
	}
}

func TestStartupInitializesPendingClaudeReviewOnceWithoutStatusRediscovery(t *testing.T) {
	a, store, _, root := testApp(t)
	token := "01900000-0000-7000-8000-000000000001"
	record := state.ReviewSession{ID: "startup-review", ParentID: "01900000-0000-7000-8000-000000000099", RuntimeToken: token, ChildID: token, Dir: root, Provider: "claude", Requirement: "restore pending review"}
	if err := store.PutReviewSession(record); err != nil {
		t.Fatal(err)
	}
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	defer a.terms.CloseAll()
	if err := a.terms.StartUnboundWithOptions(token, "fixture", root, nil, nil); err != nil {
		t.Fatal(err)
	}
	source, _ := a.providers.Lookup(provider.Claude)
	var reads atomic.Int32
	source.(*claudeprovider.Adapter).History = func() ([]*session.Session, error) {
		reads.Add(1)
		return []*session.Session{{ID: token, Dir: root}}, nil
	}
	a.lifecycle.id = 1
	a.lifecycle.ctx = context.Background()
	pending := a.identities.reset(1)
	a.initializeReviewIdentities(pending)
	a.reconcileRestorableIdentities(context.Background(), false)
	if !reflect.DeepEqual(a.GetOpenSessions(), []string{token}) || reads.Load() != 1 {
		t.Fatal("startup pending review did not confirm", reads.Load(), a.GetOpenSessions())
	}
	a.store = nil
	for range 4 {
		a.GetAgents()
		a.reconcileRestorableIdentities(context.Background(), false)
	}
	if reads.Load() != 1 {
		t.Fatal("completed startup pending review retained history queries", reads.Load())
	}
}
