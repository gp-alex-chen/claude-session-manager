package app

import (
	"context"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider/antigravity"
)

// Include the reference query and subsequent provider/terminal persistence.
const agentStopWaitTimeout = antigravity.RestoreTimeout + 15*time.Second

// A stopping flag is an ownership claim, not proof that the restore snapshot
// has reached disk. Window shutdown must await an in-flight update's owner.
func (a *App) claimStop() (uint64, chan struct{}, bool) {
	return a.lifecycle.claimStop()
}

func (c *lifecycleCoordinator) claimStop() (uint64, chan struct{}, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.id != 0 && c.ctx == nil {
		return c.id, nil, false
	}
	if c.stopping {
		return c.id, c.stoppingDone, false
	}
	c.stopping = true
	c.stoppingDone = make(chan struct{})
	return c.id, c.stoppingDone, true
}

func (a *App) claimShutdownStop() (uint64, chan struct{}, bool) {
	return a.lifecycle.claimShutdownStop(a.log)
}

func (c *lifecycleCoordinator) claimShutdownStop(log func(string)) (uint64, chan struct{}, bool) {
	for {
		generation, done, owner := c.claimStop()
		if owner || done == nil {
			return generation, done, owner
		}
		select {
		case <-done:
		case <-time.After(agentStopWaitTimeout):
			log("等待已有退出保存流程超时")
			return generation, nil, false
		}
		c.mu.Lock()
		same := c.id == generation
		c.mu.Unlock()
		if !same {
			return generation, nil, false
		}
	}
}

func (a *App) completeStop(generation uint64, done chan struct{}, reopen bool) {
	a.lifecycle.completeStop(generation, done, reopen)
	if reopen {
		a.signalProviderUpdate()
		a.signalReviewFeedback()
	}
}

func (c *lifecycleCoordinator) completeStop(generation uint64, done chan struct{}, reopen bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if reopen && c.id == generation && c.stoppingDone == done {
		c.stopping = false
		c.stoppingDone = nil
	}
	close(done)
}

func (c *lifecycleCoordinator) launchSnapshot() (generation uint64, ctx context.Context, closed bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.id, c.ctx, c.stopping || (c.id != 0 && c.ctx == nil)
}

func (c *lifecycleCoordinator) launchCurrent(generation uint64, preparation context.Context) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.id == generation && !c.stopping && preparation.Err() == nil && (generation == 0 || c.ctx != nil)
}

func (c *lifecycleCoordinator) runningContext(ctx context.Context) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return ctx.Err() == nil && c.ctx == ctx && !c.stopping
}
