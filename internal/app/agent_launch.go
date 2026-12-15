package app

import (
	"context"
	"errors"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

type pendingAgentLaunch struct {
	targetID    string
	generation  uint64
	ctx         context.Context
	cancel      context.CancelFunc
	done        chan struct{}
	predecessor <-chan struct{}
}

func (a *App) startAntigravityPTY(token string, ref *provider.SessionRef, dir string) error {
	return a.startAntigravityPTYWithHistory(token, ref, dir, nil, nil)
}

func (a *App) startAntigravityPTYWithHistory(token string, ref *provider.SessionRef, dir string, history provider.StartupHistory, preparation context.Context) error {
	return a.startAntigravityPTYWithReview(token, ref, dir, history, preparation, nil)
}

func (a *App) startAntigravityPTYWithReview(token string, ref *provider.SessionRef, dir string, history provider.StartupHistory, preparation context.Context, review *reviewLaunchOptions) error {
	generation, runtimeCtx, closed := a.lifecycle.launchSnapshot()
	if closed {
		return errors.New("应用已关闭，无法启动终端")
	}
	if runtimeCtx == nil {
		runtimeCtx = context.Background()
	}
	launchCtx := runtimeCtx
	if preparation != nil {
		launchCtx = preparation
	}
	targetID := ""
	if ref != nil {
		targetID, _ = provider.EncodeKey(*ref)
	}
	pending, err := a.beginAgentLaunchForSession(token, launchCtx, generation, targetID)
	if err != nil {
		return err
	}
	defer a.finishAgentLaunch(token, pending)
	if pending.predecessor != nil {
		select {
		case <-pending.predecessor:
		case <-pending.ctx.Done():
			return pending.ctx.Err()
		}
	}
	current := func() bool {
		return a.lifecycle.launchCurrent(generation, pending.ctx)
	}
	// Reopening an already confirmed runtime requires no metadata query.
	a.launch.mu.Lock()
	if err := a.checkLaunchDeletion(ref); err != nil {
		a.launch.mu.Unlock()
		return err
	}
	if !current() {
		a.launch.mu.Unlock()
		return errors.New("终端启动已取消")
	}
	if ref != nil && a.terms.IsRunning(token) {
		matches := a.agentRuntimeMatches(token, *ref)
		a.launch.mu.Unlock()
		if !matches {
			return errors.New("此终端已切换会话，请先关闭再恢复原会话")
		}
		return nil
	}
	a.launch.mu.Unlock()

	// ACP metadata can be slow or ignore cancellation. It must not hold up
	// independent launches, status delivery or shutdown.
	req := provider.OpenRequest{Ref: ref, Dir: dir, RuntimeToken: token, RuntimeContext: runtimeCtx}
	var spec provider.LaunchSpec
	if history != nil {
		spec, err = history.PrepareLaunch(pending.ctx, req)
	} else {
		spec, err = a.providers.PrepareLaunch(pending.ctx, provider.Antigravity, req)
	}
	if err != nil {
		return err
	}
	transferred := false
	defer func() {
		if !transferred && spec.Close != nil {
			spec.Close()
		}
	}()
	command, err := a.prepareAgentLaunchCommand(provider.Antigravity, &spec, review)
	if err != nil {
		return err
	}
	if submit := a.reviewToolForLaunch(provider.Antigravity, ref, dir, review); submit != nil {
		if err := a.attachReviewCLI(runtimeCtx, token, &spec, submit); err != nil {
			return err
		}
	}
	a.launch.mu.Lock()
	defer a.launch.mu.Unlock()
	if !current() {
		return errors.New("终端启动已取消")
	}
	err = a.commitAgentLaunch(token, pending, func() error {
		if err := a.checkLaunchDeletion(ref); err != nil {
			return err
		}
		return a.startPreparedAgentPTY(token, provider.Antigravity, command, dir, spec, review != nil)
	})
	transferred = err == nil
	return err
}

func (a *App) beginAgentLaunch(token string, parent context.Context, generations ...uint64) (*pendingAgentLaunch, error) {
	var generation uint64
	if len(generations) > 0 {
		generation = generations[0]
	} else {
		a.lifecycle.mu.Lock()
		generation = a.lifecycle.id
		a.lifecycle.mu.Unlock()
	}
	return a.beginAgentLaunchForSession(token, parent, generation, "")
}

func (a *App) beginAgentLaunchForSession(token string, parent context.Context, generation uint64, targetID string) (*pendingAgentLaunch, error) {
	return a.launch.begin(token, parent, generation, targetID)
}

func (c *launchCoordinator) begin(token string, parent context.Context, generation uint64, targetID string) (*pendingAgentLaunch, error) {
	ctx, cancel := context.WithCancel(parent)
	c.agentMu.Lock()
	defer c.agentMu.Unlock()
	if c.pending == nil {
		c.pending = make(map[string]*pendingAgentLaunch)
	}
	old := c.pending[token]
	if old != nil && old.ctx.Err() == nil {
		cancel()
		return nil, errors.New("该终端正在启动，请稍候")
	}
	pending := &pendingAgentLaunch{targetID: targetID, generation: generation, ctx: ctx, cancel: cancel, done: make(chan struct{})}
	if old != nil {
		pending.predecessor = old.done
	}
	c.pending[token] = pending
	return pending, nil
}

func (a *App) finishAgentLaunch(token string, pending *pendingAgentLaunch) {
	a.launch.finish(token, pending)
}

func (c *launchCoordinator) finish(token string, pending *pendingAgentLaunch) {
	pending.cancel()
	// Keep cleanup ordered across canceled replacements of the same token.
	// No app lock is held while waiting; close can still cancel the new owner.
	if pending.predecessor != nil {
		<-pending.predecessor
	}
	c.agentMu.Lock()
	defer c.agentMu.Unlock()
	if c.pending[token] == pending {
		delete(c.pending, token)
	}
	close(pending.done)
}

func (a *App) commitAgentLaunch(token string, pending *pendingAgentLaunch, start func() error) error {
	return a.launch.commit(token, pending, start)
}

func (c *launchCoordinator) commit(token string, pending *pendingAgentLaunch, start func() error) error {
	c.agentMu.Lock()
	defer c.agentMu.Unlock()
	if c.pending[token] != pending || pending.ctx.Err() != nil {
		return errors.New("终端启动已取消")
	}
	return start()
}

func (a *App) killAgentRuntime(token string) {
	// Serialize the final PTY registration with close. Closing before commit
	// cancels preparation; closing after commit tears down that exact runtime.
	a.launch.agentMu.Lock()
	defer a.launch.agentMu.Unlock()
	a.revokeSessionRestore(token)
	if pending := a.launch.pending[token]; pending != nil {
		pending.cancel()
	}
	if a.terms != nil {
		a.terms.Kill(token)
	}
}

func (a *App) cancelAgentLaunches(generation uint64) {
	a.invalidateSessionRestoreGenerations(generation, false, false)
	a.launch.cancelGeneration(generation)
}

func (c *launchCoordinator) cancelGeneration(generation uint64) {
	c.agentMu.Lock()
	defer c.agentMu.Unlock()
	for _, pending := range c.pending {
		if pending.generation == generation {
			pending.cancel()
		}
	}
}

func (a *App) checkLaunchDeletion(ref *provider.SessionRef) error {
	if ref == nil {
		return nil
	}
	key, _ := provider.EncodeKey(*ref)
	return a.reviewDeletionError(key)
}

func (a *App) prepareAgentLaunchCommand(id provider.ID, spec *provider.LaunchSpec, review *reviewLaunchOptions) (string, error) {
	if review != nil {
		return a.prepareReviewCommand(id, spec, review)
	}
	return a.renderAgentCommand(id, *spec)
}

// Register under the caller's existing launch boundary. AG enters through
// its pending commit; ordinary launches remain serialized by launch.mu.
// Ownership of spec.Close transfers only on successful registration.
func (a *App) startPreparedAgentPTY(token string, id provider.ID, command, dir string, spec provider.LaunchSpec, review bool) error {
	var err error
	switch {
	case id == provider.Antigravity:
		err = a.terms.StartUnboundWithOptions(token, command, dir, spec.Env, spec.Close)
	case id == provider.Claude && review:
		err = a.terms.StartUnboundWithOptions(token, command, dir, spec.Env, spec.Close)
		if err == nil {
			a.clearAdoptionCancellation(token)
		}
	case spec.Close == nil && len(spec.Env) == 0:
		err = a.startPTY(token, command, dir)
	default:
		err = a.terms.StartWithOptions(token, command, dir, spec.Env, spec.Close)
		if err == nil {
			a.clearAdoptionCancellation(token)
		}
	}
	if err == nil {
		a.noteStartupSessionStarted(token)
	}
	return err
}

func (a *App) agentRuntimeMatches(token string, ref provider.SessionRef) bool {
	if ref.Provider != provider.Antigravity {
		return a.terms.IsSession(token, token)
	}
	p, err := a.providers.Lookup(provider.Antigravity)
	if err != nil {
		return false
	}
	runtime, ok := p.(interface{ RuntimeMatches(string, string) bool })
	return ok && runtime.RuntimeMatches(token, ref.ID)
}
