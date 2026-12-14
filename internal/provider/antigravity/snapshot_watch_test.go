package antigravity

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func TestSnapshotWatchRegistersBeforeLaunchReturnsAndInitialRefresh(t *testing.T) {
	root := t.TempDir()
	bin := filepath.Join(root, "agy.exe")
	if err := os.WriteFile(bin, []byte("synthetic binary; never executed"), 0600); err != nil {
		t.Fatal(err)
	}
	p := New(Config{Lookup: func(string) (string, error) { return bin, nil }, HelperExecutable: bin, TempRoot: root})
	registrations := 0
	p.watchSnapshot = func(ctx context.Context, path string) (<-chan struct{}, error) {
		registrations++
		if err := os.WriteFile(path, []byte(`{"agent_state":"working","conversation_title":"Registered first"}`), 0600); err != nil {
			t.Fatal(err)
		}
		changes := make(chan struct{})
		go func() { <-ctx.Done(); close(changes) }()
		return changes, nil
	}
	spec, err := p.PrepareLaunch(context.Background(), provider.OpenRequest{RuntimeToken: "new-antigravity-watch-fixture", Dir: root})
	if err != nil {
		t.Fatal(err)
	}
	defer spec.Close()
	if registrations != 1 {
		t.Fatalf("launch returned without synchronous snapshot watch registration: %d", registrations)
	}
	rows, _ := p.Snapshot(context.Background())
	if len(rows) != 1 || rows[0].State != "working" || rows[0].Name != "Registered first" {
		t.Fatal("initial refresh preceded registration", rows)
	}
}

type fakeSnapshotWatch struct {
	changes chan struct{}
	once    sync.Once
}

func newFakeSnapshotWatch(ctx context.Context) *fakeSnapshotWatch {
	watch := &fakeSnapshotWatch{changes: make(chan struct{}, 8)}
	go func() { <-ctx.Done(); watch.close() }()
	return watch
}
func (w *fakeSnapshotWatch) close() { w.once.Do(func() { close(w.changes) }) }
func newSnapshotWatchAdapter(t *testing.T, watch snapshotWatch, config Config) *Adapter {
	t.Helper()
	root := t.TempDir()
	bin := filepath.Join(root, "agy.exe")
	if err := os.WriteFile(bin, []byte("synthetic executable; never run"), 0600); err != nil {
		t.Fatal(err)
	}
	config.Lookup = func(string) (string, error) { return bin, nil }
	config.HelperExecutable = bin
	config.TempRoot = root
	if config.Getenv == nil {
		config.Getenv = func(string) string { return root }
	}
	config.WatchSnapshot = watch
	return New(config)
}
func prepareSnapshotWatch(t *testing.T, p *Adapter, token string) (provider.LaunchSpec, *antigravityRuntime) {
	t.Helper()
	spec, err := p.PrepareLaunch(context.Background(), provider.OpenRequest{RuntimeToken: token, Dir: p.config.TempRoot})
	if err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	runtime := p.runtimes[token]
	p.mu.Unlock()
	return spec, runtime
}
func expectSnapshotState(t *testing.T, p *Adapter, index int, state string) {
	t.Helper()
	rows, err := p.Snapshot(context.Background())
	if err != nil || len(rows) <= index || rows[index].State != state {
		t.Fatal("unexpected in-memory snapshot", rows, err)
	}
}
func TestSnapshotWatchEventsAreImmediateAndIdleRuntimesDoNotPoll(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		watches := map[string]*fakeSnapshotWatch{}
		events := make(chan provider.Event, 32)
		identities := make(chan string, 4)
		p := newSnapshotWatchAdapter(t, func(ctx context.Context, path string) (<-chan struct{}, error) {
			watch := newFakeSnapshotWatch(ctx)
			watches[path] = watch
			return watch.changes, nil
		}, Config{
			EventSink: func(event provider.Event) { events <- event }, OnIdentity: func(_, id string) { identities <- id },
		})
		first, r1 := prepareSnapshotWatch(t, p, "new-antigravity-event-one")
		defer first.Close()
		second, r2 := prepareSnapshotWatch(t, p, "new-antigravity-event-two")
		defer second.Close()
		id := "01900000-0000-7000-8000-000000000001"
		if err := WriteSnapshot(strings.NewReader(`{"conversation_id":"`+id+`","agent_state":"working","quota":{"gemini-5h":{"remaining_fraction":0.5}}}`), r1.snapshotPath); err != nil {
			t.Fatal(err)
		}
		watches[r1.snapshotPath].changes <- struct{}{}
		synctest.Wait()
		expectSnapshotState(t, p, 0, "working")
		expectSnapshotState(t, p, 1, "unknown")
		select {
		case got := <-identities:
			if got != id {
				t.Fatal(got)
			}
		default:
			t.Fatal("event refresh omitted durable identity callback")
		}
		kinds := map[provider.EventKind]bool{}
		for len(events) > 0 {
			event := <-events
			if event.Provider != provider.Antigravity {
				t.Fatal(event)
			}
			kinds[event.Kind] = true
		}
		for _, kind := range []provider.EventKind{provider.EventStatusChanged, provider.EventIdentityObserved, provider.EventHistoryChanged, provider.EventQuotaChanged} {
			if !kinds[kind] {
				t.Fatal("event refresh omitted typed event", kind)
			}
		}
		if err := WriteSnapshot(strings.NewReader(`{"agent_state":"working"}`), r2.snapshotPath); err != nil {
			t.Fatal(err)
		}
		<-time.After(5 * time.Second)
		synctest.Wait()
		expectSnapshotState(t, p, 1, "unknown") // No notification, so no 300ms/idle polling.
		watches[r2.snapshotPath].changes <- struct{}{}
		synctest.Wait()
		expectSnapshotState(t, p, 1, "working")
	})
}
func TestSnapshotWatchBusyCommitRetainsTheOnlyDirtyNotification(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var watch *fakeSnapshotWatch
		p := newSnapshotWatchAdapter(t, func(ctx context.Context, _ string) (<-chan struct{}, error) {
			watch = newFakeSnapshotWatch(ctx)
			return watch.changes, nil
		}, Config{})
		spec, r := prepareSnapshotWatch(t, p, "new-antigravity-busy-event")
		defer spec.Close()
		unlock, err := lockAntigravitySnapshot(r.snapshotPath, true)
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			if unlock != nil {
				unlock()
			}
		}()
		// Model WriteSnapshot after rename but before releasing snapshot.lock.
		if err := os.WriteFile(r.snapshotPath, []byte(`{"conversation_id":"01900000-0000-7000-8000-000000000001","agent_state":"working","quota_observed_at":123,"quota":{"gemini-5h":{"remaining_fraction":0.5}}}`), 0600); err != nil {
			t.Fatal(err)
		}
		watch.changes <- struct{}{}
		synctest.Wait()
		expectSnapshotState(t, p, 0, "unknown")
		<-time.After(snapshotBusyRetry)
		synctest.Wait()
		expectSnapshotState(t, p, 0, "unknown")
		unlock()
		unlock = nil
		<-time.After(snapshotBusyRetry)
		synctest.Wait()
		expectSnapshotState(t, p, 0, "working")
		if p.QuotaRevision() != 1 {
			t.Fatal("dirty retry lost committed quota", p.QuotaRevision())
		}
		if err := WriteSnapshot(strings.NewReader(`{"agent_state":"idle"}`), r.snapshotPath); err != nil {
			t.Fatal(err)
		}
		<-time.After(time.Second)
		synctest.Wait()
		expectSnapshotState(t, p, 0, "working") // Successful retry removed its one-shot timer.
	})
}
func TestSnapshotWatchRegistrationFailureAndUnexpectedCloseRearmOnlyOnFallback(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var registrations atomic.Int32
		var watch *fakeSnapshotWatch
		p := newSnapshotWatchAdapter(t, func(ctx context.Context, _ string) (<-chan struct{}, error) {
			if registrations.Add(1) == 1 {
				return nil, errors.New("synthetic registration failure")
			}
			watch = newFakeSnapshotWatch(ctx)
			return watch.changes, nil
		}, Config{})
		spec, r := prepareSnapshotWatch(t, p, "new-antigravity-watch-recovery")
		defer spec.Close()
		if err := WriteSnapshot(strings.NewReader(`{"agent_state":"working"}`), r.snapshotPath); err != nil {
			t.Fatal(err)
		}
		<-time.After(snapshotWatchRetry - time.Millisecond)
		synctest.Wait()
		expectSnapshotState(t, p, 0, "unknown")
		<-time.After(time.Millisecond)
		synctest.Wait()
		expectSnapshotState(t, p, 0, "working")
		if registrations.Load() != 2 {
			t.Fatal("failed registration did not rearm", registrations.Load())
		}
		if err := WriteSnapshot(strings.NewReader(`{"agent_state":"idle"}`), r.snapshotPath); err != nil {
			t.Fatal(err)
		}
		<-time.After(3 * time.Second)
		synctest.Wait()
		expectSnapshotState(t, p, 0, "working")
		if registrations.Load() != 2 {
			t.Fatal("healthy watch kept a fallback timer", registrations.Load())
		}
		watch.changes <- struct{}{}
		synctest.Wait()
		expectSnapshotState(t, p, 0, "idle")
		watch.close()
		synctest.Wait()
		if err := WriteSnapshot(strings.NewReader(`{"agent_state":"working"}`), r.snapshotPath); err != nil {
			t.Fatal(err)
		}
		<-time.After(snapshotWatchRetry)
		synctest.Wait()
		expectSnapshotState(t, p, 0, "working")
		if registrations.Load() != 3 {
			t.Fatal("closed notification channel did not re-register", registrations.Load())
		}
		<-time.After(3 * time.Second)
		synctest.Wait()
		if registrations.Load() != 3 {
			t.Fatal("recovered watcher kept re-registering", registrations.Load())
		}
	})
}
func TestSnapshotWatchCleanupWaitsForWatchCloseThenReadsTail(t *testing.T) {
	for _, busy := range []bool{false, true} {
		t.Run(map[bool]string{false: "tail", true: "busy-tail"}[busy], func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				id := "01900000-0000-7000-8000-000000000001"
				identities := make(chan string, 4)
				events := make(chan provider.Event, 16)
				p := newSnapshotWatchAdapter(t, func(ctx context.Context, path string) (<-chan struct{}, error) {
					changes := make(chan struct{})
					go func() {
						<-ctx.Done()
						var unlock func()
						if busy {
							var err error
							unlock, err = lockAntigravitySnapshot(path, true)
							if err != nil {
								t.Error(err)
								close(changes)
								return
							}
						}
						if err := os.WriteFile(path, []byte(`{"conversation_id":"`+id+`","agent_state":"idle","quota_observed_at":123,"quota":{"gemini-5h":{"remaining_fraction":0.5}}}`), 0600); err != nil {
							t.Error(err)
						}
						close(changes)
						if unlock != nil {
							<-time.After(2 * snapshotBusyRetry)
							unlock()
						}
					}()
					return changes, nil
				}, Config{OnIdentity: func(_, id string) { identities <- id }, EventSink: func(event provider.Event) { events <- event }})
				spec, r := prepareSnapshotWatch(t, p, "new-antigravity-watch-tail")
				spec.Close()
				select {
				case got := <-identities:
					if got != id {
						t.Fatal(got)
					}
				default:
					t.Fatal("cleanup missed the tail identity written before watch close")
				}
				if _, err := os.Stat(filepath.Dir(r.snapshotPath)); !os.IsNotExist(err) {
					t.Fatal("owned directory outlived cleanup", err)
				}
				quotaEvents := []uint64{}
				for len(events) > 0 {
					event := <-events
					if event.Kind == provider.EventQuotaChanged {
						quotaEvents = append(quotaEvents, event.Revision)
					}
				}
				if len(quotaEvents) != 2 || quotaEvents[0] != 1 || quotaEvents[1] != 2 {
					t.Fatal("cleanup lost committed quota or removal event", quotaEvents)
				}
			})
		})
	}
}
func TestSnapshotWatchCleanupBusyDeadlineKeepsKnownStateAndDoesNotHang(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		release := make(chan struct{})
		p := newSnapshotWatchAdapter(t, func(ctx context.Context, path string) (<-chan struct{}, error) {
			if err := os.WriteFile(path, []byte(`{"agent_state":"working"}`), 0600); err != nil {
				t.Fatal(err)
			}
			changes := make(chan struct{})
			go func() {
				<-ctx.Done()
				unlock, err := lockAntigravitySnapshot(path, true)
				if err != nil {
					t.Error(err)
					close(changes)
					return
				}
				defer unlock()
				if err := os.WriteFile(path, []byte(`{"agent_state":"idle"}`), 0600); err != nil {
					t.Error(err)
				}
				close(changes)
				<-release
			}()
			return changes, nil
		}, Config{})
		spec, r := prepareSnapshotWatch(t, p, "new-antigravity-watch-bounded-close")
		before := time.Now()
		spec.Close()
		if elapsed := time.Since(before); elapsed != snapshotFinalRetry {
			t.Fatal("busy final read did not respect bounded retry", elapsed)
		}
		if r.info.State != "working" {
			t.Fatal("busy deadline discarded the known snapshot", r.info)
		}
		close(release)
		synctest.Wait()
		<-time.After(100 * time.Millisecond)
		synctest.Wait()
		if _, err := os.Stat(filepath.Dir(r.snapshotPath)); !os.IsNotExist(err) {
			t.Fatal("owned directory was not removed after writer release", err)
		}
	})
}
func TestSnapshotWatchNativeAtomicRenameRefreshesWithoutActiveStatusQuery(t *testing.T) {
	changed := make(chan struct{}, 8)
	p := newSnapshotWatchAdapter(t, nil, Config{OnChange: func() { changed <- struct{}{} }})
	spec, r := prepareSnapshotWatch(t, p, "new-antigravity-native-watch")
	defer spec.Close()
	if err := WriteSnapshot(strings.NewReader(`{"agent_state":"working","conversation_title":"OS event"}`), r.snapshotPath); err != nil {
		t.Fatal(err)
	}
	select {
	case <-changed:
	case <-time.After(5 * time.Second):
		t.Fatal("native snapshot notification was not delivered")
	}
	rows, _ := p.Snapshot(context.Background())
	if len(rows) != 1 || rows[0].State != "working" || rows[0].Name != "OS event" {
		t.Fatal("native event required active polling", rows)
	}
}
