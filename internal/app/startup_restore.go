package app

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

type SessionRestoreResult struct {
	Token   string                 `json:"token"`
	History ProviderSessionsResult `json:"history"`
}
type sessionRestoreBatch struct {
	token      string
	provider   provider.ID
	generation uint64
	ctx        context.Context
	cancel     context.CancelFunc
	history    provider.StartupHistory
	sessions   map[string]SessionInfo
	consumed   map[string]bool
	launches   map[string]context.CancelFunc
	expires    time.Time
}

// BeginSessionRestore owns both the displayed history and the launch proof.
// The browser receives an opaque lease, never authority to supply a catalog.
func (a *App) BeginSessionRestore(id string) (SessionRestoreResult, error) {
	if provider.ID(id) != provider.Antigravity {
		return SessionRestoreResult{}, errors.New("此来源不支持批量启动恢复")
	}
	p, err := a.providers.Lookup(provider.ID(id))
	if err != nil {
		return SessionRestoreResult{}, err
	}
	source, ok := p.(provider.StartupHistoryProvider)
	if !ok {
		return SessionRestoreResult{}, errors.New("此来源不支持批量启动恢复")
	}
	a.lifecycle.mu.Lock()
	saved, err := a.captureStartupRestoreReferencesLocked()
	generation, parent, stopping := a.lifecycle.id, a.lifecycle.ctx, a.lifecycle.stopping
	a.lifecycle.mu.Unlock()
	if err != nil {
		return SessionRestoreResult{}, err
	}
	allowed := map[string]bool{}
	for _, key := range saved {
		ref, err := provider.DecodeKey(key)
		if err == nil && ref.Provider == provider.ID(id) && p.ValidateSessionID(ref.ID) == nil {
			allowed[key] = false
		}
	}
	if stopping || (generation != 0 && parent == nil) {
		return SessionRestoreResult{}, errors.New("应用已关闭")
	}
	if parent == nil {
		parent = context.Background()
	}
	nonce := make([]byte, 24)
	if _, err = rand.Read(nonce); err != nil {
		return SessionRestoreResult{}, err
	}
	ctx, cancel := context.WithCancel(parent)
	batch := &sessionRestoreBatch{token: hex.EncodeToString(nonce), provider: provider.ID(id), generation: generation, ctx: ctx, cancel: cancel, consumed: allowed, sessions: map[string]SessionInfo{}}
	a.restore.mu.Lock()
	if a.restore.batches == nil {
		a.restore.batches = map[string]*sessionRestoreBatch{}
	}
	for token, old := range a.restore.batches {
		if old.provider == batch.provider {
			old.cancel()
			delete(a.restore.batches, token)
		}
	}
	a.restore.batches[batch.token] = batch
	a.restore.mu.Unlock()
	success := false
	defer func() {
		if !success {
			a.EndSessionRestore(batch.token)
		}
	}()
	rows, history, err := source.ReadStartupHistory(ctx)
	if err != nil {
		return SessionRestoreResult{}, err
	}
	if err = ctx.Err(); err != nil {
		return SessionRestoreResult{}, err
	}
	valid := []provider.Session{}
	for _, row := range rows {
		if row.Ref.Provider == batch.provider && p.ValidateSessionID(row.Ref.ID) == nil {
			valid = append(valid, row)
		}
	}
	result := a.formatProviderSessions(valid, []provider.ID{batch.provider}, nil)
	a.restore.mu.Lock()
	defer a.restore.mu.Unlock()
	a.lifecycle.mu.Lock()
	current := a.lifecycle.id == generation && !a.lifecycle.stopping && (generation == 0 || a.lifecycle.ctx != nil)
	closed := map[string]bool{}
	for key, value := range a.restore.closedIDs {
		closed[key] = value
	}
	a.lifecycle.mu.Unlock()
	if !current || a.restore.batches[batch.token] != batch || ctx.Err() != nil {
		return SessionRestoreResult{}, errors.New("启动恢复已取消")
	}
	if history == nil {
		return SessionRestoreResult{}, errors.New("启动历史未提供完整快照")
	}
	batch.history = history
	batch.expires = time.Now().Add(2 * time.Minute)
	for _, row := range result.Sessions {
		if _, ok := allowed[row.ID]; ok && !closed[row.ID] {
			batch.sessions[row.ID] = row
		}
	}
	success = true
	return SessionRestoreResult{Token: batch.token, History: result}, nil
}

func (a *App) RestoreSession(token, id string) (string, error) {
	a.restore.mu.Lock()
	batch := a.restore.batches[token]
	if batch == nil || batch.ctx.Err() != nil || batch.history == nil || !time.Now().Before(batch.expires) {
		a.restore.mu.Unlock()
		return "", errors.New("启动恢复凭据无效或已过期，请手动打开")
	}
	row, allowed := batch.sessions[id]
	used, known := batch.consumed[id]
	a.lifecycle.mu.Lock()
	current := a.lifecycle.id == batch.generation && !a.lifecycle.stopping && (batch.generation == 0 || a.lifecycle.ctx != nil) && !a.restore.closedIDs[id]
	a.lifecycle.mu.Unlock()
	if !current || !allowed || !known || used {
		a.restore.mu.Unlock()
		return "", errors.New("此会话的启动恢复已失效或已取消")
	}
	ref, err := provider.DecodeKey(id)
	if err != nil || ref.Provider != batch.provider {
		a.restore.mu.Unlock()
		return "", errors.New("启动恢复来源不一致")
	}
	batch.consumed[id] = true
	ctx, cancel := context.WithDeadline(batch.ctx, batch.expires)
	if batch.launches == nil {
		batch.launches = map[string]context.CancelFunc{}
	}
	batch.launches[id] = cancel
	history := batch.history
	a.restore.mu.Unlock()
	defer cancel()
	if err := a.startAntigravityPTYWithHistory(id, &ref, row.Dir, history, ctx); err != nil {
		return "", err
	}
	return id, nil
}

func (a *App) EndSessionRestore(token string) {
	a.restore.end(token)
}
func (c *restoreCoordinator) end(token string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if batch := c.batches[token]; batch != nil {
		batch.cancel()
		delete(c.batches, token)
	}
}
func (a *App) invalidateSessionRestores() { a.invalidateSessionRestoreGenerations(0, true, true) }
func (a *App) invalidateSessionRestoreGenerations(generation uint64, older, all bool) {
	a.restore.invalidateGenerations(generation, older, all)
}
func (c *restoreCoordinator) invalidateGenerations(generation uint64, older, all bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for token, batch := range c.batches {
		if all || (older && batch.generation < generation) || (!older && batch.generation == generation) {
			batch.cancel()
			delete(c.batches, token)
		}
	}
}
func (a *App) revokeSessionRestore(id string) {
	a.lifecycle.mu.Lock()
	_, _ = a.captureStartupRestoreReferencesLocked()
	if a.restore.closedIDs == nil {
		a.restore.closedIDs = map[string]bool{}
	}
	a.restore.closedIDs[id] = true
	a.lifecycle.mu.Unlock()
	a.restore.revoke(id)
}

func (c *restoreCoordinator) revoke(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, batch := range c.batches {
		if _, ok := batch.consumed[id]; ok {
			batch.consumed[id] = true
			if cancel := batch.launches[id]; cancel != nil {
				cancel()
			}
		}
	}
}

// lifecycle.mu guards the original startup set. Live Manager persistence may
// change the file while slower providers are still obtaining their history.
func (a *App) captureStartupRestoreReferencesLocked() ([]string, error) {
	// Shutdown advances lifecycle.id before its final atomic close. Late reads
	// and revocations must keep the stopping owner's snapshot and flags.
	if a.lifecycle.stopping && !a.restore.savedReady {
		return nil, nil
	}
	if !a.restore.savedReady || (!a.lifecycle.stopping && a.restore.savedGeneration != a.lifecycle.id) {
		a.restore.savedIDs, a.restore.savedError = a.store.LoadOpen()
		a.restore.savedReady = true
		a.restore.savedGeneration = a.lifecycle.id
		a.restore.closedIDs = map[string]bool{}
		a.restore.startedIDs = map[string]bool{}
	}
	ids := make([]string, 0, len(a.restore.savedIDs))
	for _, id := range a.restore.savedIDs {
		if !a.restore.closedIDs[id] {
			ids = append(ids, id)
		}
	}
	return ids, a.restore.savedError
}

func (a *App) noteStartupSessionStarted(id string) {
	a.lifecycle.mu.Lock()
	defer a.lifecycle.mu.Unlock()
	if !a.restore.savedReady || a.restore.savedGeneration != a.lifecycle.id {
		return
	}
	for _, saved := range a.restore.savedIDs {
		if saved == id {
			a.restore.startedIDs[id] = true
			return
		}
	}
}

// Called at the final atomic close with launch.agentMu held. Carry preserves
// only the previous startup intent, never a launched but unconfirmed identity.
func (a *App) pendingStartupRestoreReferences(generation uint64) []string {
	a.lifecycle.mu.Lock()
	defer a.lifecycle.mu.Unlock()
	if !a.restore.savedReady || a.restore.savedGeneration != generation {
		return nil
	}
	ids := []string{}
	for _, key := range a.restore.savedIDs {
		if a.restore.closedIDs[key] || a.restore.startedIDs[key] {
			continue
		}
		ref, err := provider.DecodeKey(key)
		if err != nil {
			continue
		}
		p, err := a.providers.Lookup(ref.Provider)
		if err == nil && p.ValidateSessionID(ref.ID) == nil {
			ids = append(ids, key)
		}
	}
	return ids
}
