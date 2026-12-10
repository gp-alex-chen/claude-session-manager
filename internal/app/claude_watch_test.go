package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/session"
	"github.com/gp-alex-chen/claude-session-manager/internal/winwatch"
)

func TestClaudeProjectsWatchCoalescesJSONLChangesWithinBoundedWindow(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		changes := make(chan struct{}, 8)
		registered, done := make(chan struct{}), make(chan struct{})
		updates := make(chan struct{}, 8)
		open := func(_ context.Context, root string, match func(string) bool, options ...winwatch.Options) (<-chan struct{}, error) {
			if root != "fixture-projects" || len(options) != 1 || !options[0].Recursive {
				t.Error("Claude must use its recursive projects root", root, options)
			}
			if !match("project\\nested\\CHAT.JSONL") || match("project\\metadata.json") || match("project\\chat.jsonl.tmp") {
				t.Error("incorrect JSONL matcher")
			}
			close(registered)
			return changes, nil
		}
		go func() {
			runClaudeProjectsWatch(ctx, "fixture-projects", open, func() { updates <- struct{}{} })
			close(done)
		}()
		<-registered
		changes <- struct{}{}
		changes <- struct{}{}
		synctest.Wait()
		if len(updates) != 0 {
			t.Fatal("changes weren't coalesced")
		}
		<-time.After(claudeWatchWindow - time.Millisecond)
		changes <- struct{}{}
		synctest.Wait()
		if len(updates) != 0 {
			t.Fatal("window fired early")
		}
		<-time.After(time.Millisecond)
		synctest.Wait()
		if len(updates) != 1 {
			t.Fatal("changes did not share one bounded window", len(updates))
		}
		<-updates
		changes <- struct{}{}
		synctest.Wait()
		<-time.After(claudeWatchWindow)
		synctest.Wait()
		if len(updates) != 1 {
			t.Fatal("next change was lost", len(updates))
		}
		cancel()
		close(changes)
		<-done
	})
}

func TestClaudeProjectsWatchRetriesUnavailableAndClosedRegistration(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		first, second := make(chan struct{}), make(chan struct{})
		attempts := make(chan int, 4)
		updates := make(chan struct{}, 4)
		done := make(chan struct{})
		calls := 0
		open := func(context.Context, string, func(string) bool, ...winwatch.Options) (<-chan struct{}, error) {
			calls++
			attempts <- calls
			switch calls {
			case 1:
				return nil, errors.New("synthetic unavailable directory")
			case 2:
				return first, nil
			default:
				return second, nil
			}
		}
		go func() {
			runClaudeProjectsWatch(ctx, "fixture-projects", open, func() { updates <- struct{}{} })
			close(done)
		}()
		if n := <-attempts; n != 1 {
			t.Fatal(n)
		}
		synctest.Wait()
		if len(updates) != 0 || len(attempts) != 0 {
			t.Fatal("unavailable watcher caused immediate repeated work")
		}
		<-time.After(claudeWatchRetry)
		if n := <-attempts; n != 2 {
			t.Fatal(n)
		}
		synctest.Wait()
		if len(updates) != 1 {
			t.Fatal("registration recovery did not reconcile the gap")
		}
		close(first)
		synctest.Wait()
		<-time.After(claudeWatchRetry)
		if n := <-attempts; n != 3 {
			t.Fatal(n)
		}
		synctest.Wait()
		if len(updates) != 2 {
			t.Fatal("closed watch was not reestablished")
		}
		cancel()
		close(second)
		<-done
	})
}

func TestClaudeProjectsWatchPublishesHistoryAndUsageFromRealDirectory(t *testing.T) {
	a, _, _, _ := testApp(t)
	root := t.TempDir()
	child := filepath.Join(root, "project", "nested")
	if err := os.MkdirAll(child, 0700); err != nil {
		t.Fatal(err)
	}
	catalog := session.NewCatalog(root)
	d := a.currentEvents()
	ctx, cancel := context.WithCancel(context.Background())
	registered := make(chan error, 1)
	done := make(chan struct{})
	open := func(ctx context.Context, root string, match func(string) bool, opts ...winwatch.Options) (<-chan struct{}, error) {
		changes, err := winwatch.WatchDir(ctx, root, match, opts...)
		registered <- err
		return changes, err
	}
	go func() {
		defer close(done)
		a.watchClaudeProjects(ctx, d, catalog, open)
	}()
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("Claude watch did not close its Windows handle")
		}
	}()
	select {
	case err := <-registered:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Claude watch did not register")
	}
	if err := os.WriteFile(filepath.Join(child, "session.jsonl"), []byte("{}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	history, usage := false, false
	timeout := time.After(5 * time.Second)
	for !history || !usage {
		select {
		case <-d.wake:
			b := d.take()
			history = history || reflect.DeepEqual(b.history, []string{"claude"})
			usage = usage || reflect.DeepEqual(b.usage, []usageChange{{Provider: provider.Claude}})
		case <-timeout:
			t.Fatal("Claude log write did not publish both domains", history, usage)
		}
	}
}
