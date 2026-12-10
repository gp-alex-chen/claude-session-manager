package app

// SetCompletionBadge preserves the count-only binding for older frontends.
func (a *App) SetCompletionBadge(count int, force bool) error {
	return a.SetTaskbarStatus(count, false, force)
}

// SetTaskbarStatus applies completion and waiting state as one atomic snapshot.
func (a *App) SetTaskbarStatus(count int, attention, force bool) error {
	a.lifecycle.mu.Lock()
	defer a.lifecycle.mu.Unlock()
	if a.lifecycle.completionBadge == nil {
		return nil
	}
	return a.lifecycle.completionBadge.SetStatus(count, attention, force)
}
