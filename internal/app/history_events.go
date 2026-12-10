package app

import (
	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/session"
)

// Each watcher delivers its successful snapshots in order. Runtime state is a
// hint to reread the catalog, which still supplies the authoritative identity.
func claudeHistoryObserver(sink provider.EventSink) func([]agent.AgentInfo) {
	var previous map[string]string
	return func(list []agent.AgentInfo) {
		current := make(map[string]string)
		changed := false
		for _, info := range list {
			if info.Kind != "interactive" || session.ValidateID(info.SessionID) != nil {
				continue
			}
			oldName, known := previous[info.SessionID]
			name := info.Name
			if name == "" {
				name = oldName
			}
			current[info.SessionID] = name
			changed = changed || !known || name != oldName
		}
		if previous != nil && changed {
			sink(provider.Event{Kind: provider.EventHistoryChanged, Provider: provider.Claude})
		}
		previous = current
	}
}

func (a *App) signalHistoryChanged(id provider.ID) {
	a.acceptProviderEvent(provider.Event{Kind: provider.EventHistoryChanged, Provider: id})
}
