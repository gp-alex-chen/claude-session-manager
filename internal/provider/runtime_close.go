package provider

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
