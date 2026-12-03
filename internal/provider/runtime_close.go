package provider

import (
	"encoding/json"
	"io"
)

// RuntimeCloseClaimer retires an exact native identity before its Manager close
// ticket is issued. It must release all provider locks before PTY cleanup.
type RuntimeCloseClaimer interface {
	ClaimRuntimeClose(token, nativeID string) bool
}

func (p *CodexLive) ClaimRuntimeClose(token, id string) bool {
	p.mu.Lock()
	o := p.records[token]
	p.mu.Unlock()
	if o == nil {
		return false
	}
	o.mu.Lock()
	relay := o.relay
	o.mu.Unlock()
	if relay == nil {
		return false
	}
	// Native forwarding already takes this gate before the observer. Never
	// wait for it under the identity lock, or block a request halfway through.
	select {
	case relay.writeGate <- struct{}{}:
	default:
		return false
	}
	defer relay.releaseWrite()
	relay.mu.Lock()
	closed := relay.closed
	relay.mu.Unlock()
	if closed {
		return false
	}
	p.referenceMu.Lock()
	defer p.referenceMu.Unlock()
	p.mu.Lock()
	current := p.records[token] == o
	p.mu.Unlock()
	o.mu.Lock()
	defer o.mu.Unlock()
	if !current || !o.active || !o.connected || o.closing || o.id != id || len(o.pending) != 0 {
		return false
	}
	o.closing = true
	// Closing only this relay prevents a late /new from being forwarded after
	// the observer was retired. The full Close runs later with no locks held.
	relay.mu.Lock()
	relay.closed = true
	relay.mu.Unlock()
	return true
}

func (p *AntigravityAdapter) ClaimRuntimeClose(token, id string) bool {
	p.mu.Lock()
	r := p.runtimes[token]
	p.mu.Unlock()
	if r == nil {
		return false
	}
	r.refreshMu.Lock()
	defer r.refreshMu.Unlock()
	// Hold a fresh snapshot's shared file lock through the claim. Busy, partial
	// or unreadable snapshots cannot authorize closing from cached identity.
	unlock, err := lockAntigravitySnapshot(r.snapshotPath, false)
	if err != nil {
		return false
	}
	defer unlock()
	file, err := openAntigravitySnapshot(r.snapshotPath)
	if err != nil {
		return false
	}
	data, err := io.ReadAll(io.LimitReader(file, antigravitySnapshotLimit+1))
	_ = file.Close()
	var snapshot antigravitySnapshot
	if err != nil || len(data) > antigravitySnapshotLimit || json.Unmarshal(data, &snapshot) != nil || snapshot.ConversationID != id {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.runtimes[token] != r || r.closing || !r.identitySeen || r.ambiguous || r.expectedID != id {
		return false
	}
	r.closing = true
	return true
}
