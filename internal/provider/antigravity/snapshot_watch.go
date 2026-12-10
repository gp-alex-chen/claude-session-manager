package antigravity

import (
	"context"
	"path/filepath"
	"strings"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/winwatch"
)

const (
	snapshotBusyRetry  = 50 * time.Millisecond
	snapshotWatchRetry = time.Second
	snapshotFinalRetry = 300 * time.Millisecond
)

type snapshotWatch func(context.Context, string) (<-chan struct{}, error)

func watchSnapshot(ctx context.Context, path string) (<-chan struct{}, error) {
	name := filepath.Base(path)
	return winwatch.WatchDir(ctx, filepath.Dir(path), func(filename string) bool { return strings.EqualFold(filename, name) })
}

func (p *Adapter) runSnapshotWatch(ctx context.Context, token string, r *antigravityRuntime, changes <-chan struct{}, watch snapshotWatch, dirty bool) {
	defer close(r.done)
	// winwatch closes only after cancellation has reaped outstanding overlapped
	// I/O and released its directory handles. The runtime directory outlives this.
	defer func() {
		if changes != nil {
			for range changes {
			}
		}
	}()
	var retry, fallback *time.Timer
	var retryC, fallbackC <-chan time.Time
	defer func() {
		if retry != nil {
			retry.Stop()
		}
		if fallback != nil {
			fallback.Stop()
		}
	}()
	dirtyRetry := func(pending bool) {
		if retry != nil {
			retry.Stop()
			retry = nil
			retryC = nil
		}
		if pending {
			retry = time.NewTimer(snapshotBusyRetry)
			retryC = retry.C
		}
	}
	fallbackRetry := func() { fallback = time.NewTimer(snapshotWatchRetry); fallbackC = fallback.C }
	dirtyRetry(dirty)
	if changes == nil {
		fallbackRetry()
	}
	for {
		select {
		case <-ctx.Done():
			return
		case _, ok := <-changes:
			if !ok {
				changes = nil
				fallbackRetry()
				continue
			}
			dirtyRetry(p.refresh(token, r))
		case <-retryC:
			retry = nil
			retryC = nil
			dirtyRetry(p.refresh(token, r))
		case <-fallbackC:
			fallback = nil
			fallbackC = nil
			var err error
			changes, err = watch(ctx, r.snapshotPath)
			if err != nil {
				changes = nil
			}
			dirtyRetry(p.refresh(token, r))
			if changes == nil {
				fallbackRetry()
			}
		}
	}
}

// Normal cleanup reads immediately. Only a busy commit gets a bounded series
// of one-shot retries; a stuck writer must not hold terminal teardown forever.
func (p *Adapter) refreshFinal(token string, r *antigravityRuntime) {
	if !p.refresh(token, r) {
		return
	}
	deadline := time.NewTimer(snapshotFinalRetry)
	retry := time.NewTimer(snapshotBusyRetry)
	defer deadline.Stop()
	defer retry.Stop()
	for {
		select {
		case <-deadline.C:
			return
		case <-retry.C:
			if !p.refresh(token, r) {
				return
			}
			retry.Reset(snapshotBusyRetry)
		}
	}
}
