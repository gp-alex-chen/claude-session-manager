package app

import (
	"context"
	"errors"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/notify"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

func (a *App) GetNotificationConfig() (state.NotificationConfig, error) {
	return a.store.NotificationConfig()
}

func (a *App) SetNotificationConfig(c state.NotificationConfig) error {
	a.notificationMu.Lock()
	defer a.notificationMu.Unlock()
	c, err := state.NormalizeNotificationConfig(c)
	if err != nil {
		return err
	}
	if err := a.store.SaveNotificationConfig(c); err != nil {
		return err
	}
	a.lifecycle.mu.Lock()
	service := a.notificationProgram
	a.lifecycle.mu.Unlock()
	if service != nil {
		return service.Configure(c)
	}
	return nil
}

func (a *App) GetNotificationStatus() notify.ProgramStatus {
	a.lifecycle.mu.Lock()
	service := a.notificationProgram
	a.lifecycle.mu.Unlock()
	if service == nil {
		return notify.ProgramStatus{}
	}
	return service.Status()
}

// SetNotificationAttention includes all unread endings, including ordinary
// session exits, independently of the taskbar's successful-task-only count.
func (a *App) SetNotificationAttention(count int, waiting, force bool) {
	a.lifecycle.mu.Lock()
	defer a.lifecycle.mu.Unlock()
	if a.notificationProgram != nil {
		a.notificationProgram.SetAttention(count, waiting, force)
	}
}

func (a *App) TestNotification(event string) error {
	a.notificationMu.Lock()
	defer a.notificationMu.Unlock()
	a.lifecycle.mu.Lock()
	service := a.notificationProgram
	a.lifecycle.mu.Unlock()
	if service == nil {
		return errors.New("通知服务未启动")
	}
	return service.Test(event)
}

func (a *App) bridgeNotificationStatus(ctx context.Context, id provider.ID, list []agent.AgentInfo) {
	// Only providers with authoritative completion observations feed this state
	// machine. AG status remains UI/attention data, never a success claim.
	switch id {
	case provider.Claude, provider.Codex:
		a.observeNotificationSource(ctx, string(id), list)
	}
}

func (a *App) observeNotificationSource(ctx context.Context, source string, list []agent.AgentInfo) {
	a.lifecycle.mu.Lock()
	service := a.notificationProgram
	current := a.lifecycle.ctx == ctx && !a.lifecycle.stopping && ctx.Err() == nil
	a.lifecycle.mu.Unlock()
	if current && service != nil {
		service.Observe(source, list)
	}
}
