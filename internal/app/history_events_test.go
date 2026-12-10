package app

import (
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func TestClaudeHistoryObserverSignalsInteractiveMetadata(t *testing.T) {
	d := newEventDispatcher()
	observe := claudeHistoryObserver(d.enqueue)
	const id = "01900000-0000-7000-8000-000000000001"
	for _, tc := range []struct {
		agents []agent.AgentInfo
		dirty  bool
	}{
		{nil, false},
		{[]agent.AgentInfo{{SessionID: id, Kind: "background"}}, false},
		{[]agent.AgentInfo{{SessionID: id, Kind: "interactive", Name: "first", State: "working"}}, true},
		{[]agent.AgentInfo{{SessionID: id, Kind: "interactive", Name: "first", State: "idle"}}, false},
		{[]agent.AgentInfo{{SessionID: id, Kind: "interactive", Name: ""}}, false},
		{[]agent.AgentInfo{{SessionID: id, Kind: "interactive", Name: "first"}}, false},
		{[]agent.AgentInfo{{SessionID: id, Kind: "interactive", Name: "renamed"}}, true},
		{nil, false},
	} {
		observe(tc.agents)
		batch := d.take()
		dirty := len(batch.history) == 1 && batch.history[0] == string(provider.Claude)
		select {
		case <-d.wake:
			if !tc.dirty {
				t.Fatalf("unexpected notification for %v", tc.agents)
			}
		default:
			if tc.dirty {
				t.Fatalf("missing notification for %v", tc.agents)
			}
		}
		if dirty != tc.dirty {
			t.Fatalf("dirty=%v for %v, want %v", dirty, tc.agents, tc.dirty)
		}
	}
}
