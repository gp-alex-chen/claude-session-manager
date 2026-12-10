package codex

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

type historyFunc func(context.Context) ([]provider.Session, error)

func (f historyFunc) ListSessions(ctx context.Context) ([]provider.Session, error) { return f(ctx) }

func TestCodexHistoryInvalidationDuringReadRequiresAnotherSnapshot(t *testing.T) {
	readStarted := make(chan struct{})
	release := make(chan struct{})
	defer func() {
		if release != nil {
			close(release)
		}
	}()
	gate := release
	read := 0
	p := New(historyFunc(func(context.Context) ([]provider.Session, error) {
		read++
		if read == 1 {
			close(readStarted)
			<-gate
			return []provider.Session{{Name: "before notification"}}, nil
		}
		return []provider.Session{{Name: "after notification"}}, nil
	}))
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		_, _ = p.ListSessions(context.Background())
	}()
	<-readStarted
	invalidated := make(chan struct{})
	go func() {
		p.invalidateHistory()
		close(invalidated)
	}()
	select {
	case <-invalidated:
	case <-time.After(2 * time.Second):
		t.Fatal("history notification waited behind the in-flight query")
	}
	close(release)
	release = nil
	<-finished
	rows, err := p.ListSessions(context.Background())
	if err != nil || len(rows) != 1 || rows[0].Name != "after notification" || read != 2 {
		t.Fatalf("in-flight query marked stale data fresh: rows=%+v err=%v reads=%d", rows, err, read)
	}
}

func TestCodexHistoryRefreshFailureRetainsSnapshotAndRecovers(t *testing.T) {
	clock := time.Unix(100, 0)
	failure := errors.New("CLI unavailable")
	read := 0
	p := New(historyFunc(func(context.Context) ([]provider.Session, error) {
		read++
		if read == 2 {
			return nil, failure
		}
		return []provider.Session{{Ref: provider.SessionRef{Provider: provider.Codex, ID: "01900000-0000-7000-8000-000000000001"}, Name: "saved"}}, nil
	}))
	p.now = func() time.Time { return clock }
	first, err := p.ListSessions(context.Background())
	if err != nil || len(first) != 1 {
		t.Fatalf("first read: %v %v", first, err)
	}
	first[0].Name = "caller changed copy"
	clock = clock.Add(11 * time.Second)
	stale, err := p.ListSessions(context.Background())
	if !errors.Is(err, failure) || len(stale) != 1 || stale[0].Name != "saved" {
		t.Fatalf("failed refresh lost snapshot: %v %v", stale, err)
	}
	_, err = p.ListSessions(context.Background())
	if !errors.Is(err, failure) || read != 2 {
		t.Fatalf("failed refresh was not cached: %v, reads %d", err, read)
	}
	clock = clock.Add(11 * time.Second)
	if list, err := p.ListSessions(context.Background()); err != nil || len(list) != 1 || read != 3 {
		t.Fatalf("recovery: %v %v, reads %d", list, err, read)
	}
}

func TestCodexLaunchNeverPassesInternalKeyOrBypassesPermissions(t *testing.T) {
	p := New(nil)
	id := "01900000-0000-7000-8000-000000000001"
	spec, err := p.PrepareLaunch(context.Background(), provider.OpenRequest{Ref: &provider.SessionRef{Provider: provider.Codex, ID: id}})
	if err != nil {
		t.Fatal(err)
	}
	if spec.Command != "codex" || len(spec.Args) != 3 || spec.Args[0] != "resume" || spec.Args[1] != id || spec.Args[2] != "--no-daemon" {
		t.Fatalf("resume: %#v", spec)
	}
	if spec.Identity != nil && *spec.Identity != (provider.SessionRef{Provider: provider.Codex, ID: id}) {
		t.Fatalf("identity: %#v", spec.Identity)
	}
	if _, err := p.PrepareLaunch(context.Background(), provider.OpenRequest{Ref: &provider.SessionRef{Provider: provider.Claude, ID: id}}); err == nil {
		t.Fatal("accepted wrong provider")
	}
	if _, err := p.PrepareLaunch(context.Background(), provider.OpenRequest{Ref: &provider.SessionRef{Provider: provider.Codex, ID: "abc&whoami"}}); err == nil {
		t.Fatal("accepted unsafe ID")
	}
	spec, err = p.PrepareLaunch(context.Background(), provider.OpenRequest{})
	if err != nil || len(spec.Args) != 1 || spec.Args[0] != "--no-daemon" || spec.Identity != nil {
		t.Fatalf("new: %#v %v", spec, err)
	}
}
