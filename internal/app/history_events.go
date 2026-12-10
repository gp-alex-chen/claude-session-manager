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
			a.signalHistoryChanged(provider.Claude)
		}
		previous = current
	}
}

func (a *App) signalHistoryChanged(id provider.ID) {
	a.dirtyHistoryProviders.Store(id, struct{}{})
	select {
	case a.historyChanged <- struct{}{}:
	default:
	}
}

func (a *App) emitHistoryChanged(ctx context.Context) {
	a.lifecycleMu.Lock()
	if a.ctx != ctx || a.stopping || ctx.Err() != nil {
		a.lifecycleMu.Unlock()
		return
	}
	var ids []string
	a.dirtyHistoryProviders.Range(func(key, _ any) bool {
		a.dirtyHistoryProviders.Delete(key)
		ids = append(ids, string(key.(provider.ID)))
		return true
	})
	a.lifecycleMu.Unlock()
	if len(ids) != 0 {
		sort.Strings(ids)
		runtime.EventsEmit(ctx, "sessions:history-changed", ids)
	}
}
