package antigravity

import (
	"encoding/json"
	"io"
)

func (p *Adapter) ClaimRuntimeClose(token, id string) bool {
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
