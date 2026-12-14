package antigravity

import (
	"context"
	"os"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

const (
	usageBatchDelay = 300 * time.Millisecond
	usageRetryDelay = 5 * time.Second
)

// Arm before the initial read and each recovery read. Do not extend the
// batching window on each write: a busy session should still update.
func (p *Adapter) runUsageWatch(ctx context.Context, token, id string, r *antigravityRuntime) {
	defer close(r.usageDone)
	path, err := p.transcriptPath(id)
	if err != nil {
		return
	}
	var changes <-chan struct{}
	defer func() {
		r.cancelUsage()
		if changes != nil {
			for range changes {
			}
		}
	}()
	var cursor usageCursor
	var timer *time.Timer
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()
	var wake <-chan time.Time
	schedule := func(delay time.Duration) {
		if timer == nil {
			timer = time.NewTimer(delay)
		} else {
			timer.Reset(delay)
		}
		wake = timer.C
	}
	for ctx.Err() == nil {
		if changes == nil {
			changes, err = p.watchUsage(ctx, path)
			if err != nil {
				changes = nil
			}
		}
		err = cursor.read(ctx, path)
		reading := cursor.usageReading
		reading.stale = err != nil && reading.count > 0
		p.mu.Lock()
		if ctx.Err() != nil || p.runtimes[token] != r || r.closing || !r.info.IdentityConfirmed || r.expectedID != id {
			p.mu.Unlock()
			return
		}
		changed := r.usage != reading
		r.usage = reading
		p.mu.Unlock()
		if changed {
			p.emit(provider.Event{Kind: provider.EventUsageChanged, RuntimeToken: token, SessionID: id})
		}
		if changes == nil || err != nil && !os.IsNotExist(err) {
			schedule(usageRetryDelay)
		}
	wait:
		for {
			select {
			case <-ctx.Done():
				return
			case _, ok := <-changes:
				if !ok {
					changes = nil
					schedule(usageRetryDelay)
				} else if wake == nil {
					schedule(usageBatchDelay)
				}
			case <-wake:
				wake = nil
				break wait
			}
		}
	}
}
