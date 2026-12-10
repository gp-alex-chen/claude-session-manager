package app

import (
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func TestClaudeHistoryObserverSignalsInteractiveMetadata(t *testing.T) {
	a := &App{history: historyNotifier{historyChanged: make(chan struct{}, 1)}}
	observe := a.claudeHistoryObserver()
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
		_, dirty := a.history.dirtyProviders.LoadAndDelete(provider.Claude)
		select {
		case <-a.history.historyChanged:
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
