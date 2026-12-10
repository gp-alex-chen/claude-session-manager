package app

import (
	"context"
	"sort"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/session"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

// Each watcher delivers its successful snapshots in order. Runtime state is a
// hint to reread the catalog, which still supplies the authoritative identity.
func (a *App) claudeHistoryObserver() func([]agent.AgentInfo) {
	return a.history.claudeObserver()
}

func (h *historyNotifier) claudeObserver() func([]agent.AgentInfo) {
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
			h.signalHistory(provider.Claude)
		}
		previous = current
	}
}

func (a *App) signalHistoryChanged(id provider.ID) {
	a.history.signalHistory(id)
	a.identities.signal()
}

func (h *historyNotifier) signalHistory(id provider.ID) {
	h.dirtyProviders.Store(id, struct{}{})
	select {
	case h.historyChanged <- struct{}{}:
	default:
	}
}

func (h *historyNotifier) takeDirty() []string {
	var ids []string
	h.dirtyProviders.Range(func(key, _ any) bool {
		h.dirtyProviders.Delete(key)
		ids = append(ids, string(key.(provider.ID)))
		return true
	})
	return ids
}

func (a *App) emitHistoryChanged(ctx context.Context) {
	a.lifecycle.mu.Lock()
	if a.lifecycle.ctx != ctx || a.lifecycle.stopping || ctx.Err() != nil {
		a.lifecycle.mu.Unlock()
		return
	}
	ids := a.history.takeDirty()
	a.lifecycle.mu.Unlock()
	if len(ids) != 0 {
		sort.Strings(ids)
		runtime.EventsEmit(ctx, "sessions:history-changed", ids)
	}
}
