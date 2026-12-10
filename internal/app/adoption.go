package app

import (
	"errors"
	"sort"
	"strings"
)

func (c *adoptionTracker) registerPendingAdoption(runtimeToken, sessionID string) (*pendingAdoption, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending == nil {
		c.pending = make(map[string]*pendingAdoption)
	}
	if c.cancelled == nil {
		c.cancelled = make(map[string]struct{})
	}
	if _, cancelled := c.cancelled[runtimeToken]; cancelled {
		return nil, errors.New("adoption was cancelled")
	}
	if pending, ok := c.pending[runtimeToken]; ok && pending.id != sessionID {
		return nil, errors.New("runtime token already has a different pending adoption")
	}
	pending := c.pending[runtimeToken]
	if pending == nil {
		pending = &pendingAdoption{id: sessionID}
	}
	pending.id = sessionID
	pending.count++
	c.pending[runtimeToken] = pending
	return pending, nil
}

func (c *adoptionTracker) unregisterPendingAdoption(runtimeToken, sessionID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	pending, ok := c.pending[runtimeToken]
	if !ok || pending.id != sessionID {
		return
	}
	if pending.count <= 1 {
		delete(c.pending, runtimeToken)
		return
	}
	pending.count--
	c.pending[runtimeToken] = pending
}

func (c *adoptionTracker) cancelPendingAdoption(runtimeToken string) {
	runtimeToken = strings.TrimSpace(runtimeToken)
	if runtimeToken == "" {
		return
	}
	if !strings.HasPrefix(runtimeToken, "new-") {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cancelled == nil {
		c.cancelled = make(map[string]struct{})
	}
	c.cancelled[runtimeToken] = struct{}{}
	if pending := c.pending[runtimeToken]; pending != nil {
		pending.cancelled.Store(true)
	}
}

func (c *adoptionTracker) clearAdoptionCancellation(runtimeToken string) {
	c.mu.Lock()
	delete(c.cancelled, runtimeToken)
	c.mu.Unlock()
}

func (c *adoptionTracker) pendingAdoptionIDsLocked() []string {
	ids := make([]string, 0, len(c.pending))
	seen := make(map[string]struct{}, len(c.pending))
	for _, pending := range c.pending {
		if pending == nil || pending.cancelled.Load() || pending.count <= 0 || pending.id == "" {
			continue
		}
		if _, ok := seen[pending.id]; ok {
			continue
		}
		seen[pending.id] = struct{}{}
		ids = append(ids, pending.id)
	}
	sort.Strings(ids)
	return ids
}

func (c *adoptionTracker) cancelledAdoptionTokensLocked() []string {
	seen := make(map[string]struct{}, len(c.cancelled)+len(c.pending))
	for token := range c.cancelled {
		seen[token] = struct{}{}
	}
	for token, pending := range c.pending {
		if pending != nil && pending.cancelled.Load() {
			seen[token] = struct{}{}
		}
	}
	tokens := make([]string, 0, len(seen))
	for token := range seen {
		tokens = append(tokens, token)
	}
	sort.Strings(tokens)
	return tokens
}
