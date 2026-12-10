package app

import (
	"context"
	"errors"
	"path/filepath"
	"strings"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/antigravity"
	claudeprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/claude"
	codexprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/codex"
	"github.com/gp-alex-chen/claude-session-manager/internal/session"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

func (a *App) newProviderRegistry(withCodex bool) *provider.Registry {
	r := provider.NewRegistry()
	_ = r.Register(&claudeprovider.Adapter{History: a.sessionSnapshotDetailed, GetStatus: a.claudeAgents, GetUsage: a.claudeUsage,
		FreshHistory: func() ([]*session.Session, error) {
			if a.sessionCatalog != nil {
				a.sessionCatalog.Invalidate()
			}
			return a.sessionSnapshotDetailed()
		},
		DeleteNative: func(ctx context.Context, id, dir string) error {
			return claudeprovider.Delete(ctx, a.lookPath, id, dir)
		},
		ReadText: func(ctx context.Context, id, dir string) (provider.ReviewText, error) {
			return claudeprovider.ReadReviewText(ctx, a.lookPath, id, dir)
		},
		GetQuota: func(ctx context.Context) (provider.QuotaSnapshot, error) {
			return claudeprovider.ReadQuota(ctx, a.lookPath)
		},
		RenameNative: func(ctx context.Context, id, name, dir string) error {
			err := claudeprovider.Rename(ctx, a.lookPath, id, name, dir)
			if err == nil && a.sessionCatalog != nil {
				a.sessionCatalog.Invalidate()
			}
			return err
		},
	})
	if withCodex {
		lookup := func(name string) (string, error) { return a.lookPath(name) }
		codex := codexprovider.NewSharedLive(lookup, a.signalProviderUpdate, a.store)
		codex.SetHistoryChanged(func() { a.signalHistoryChanged(provider.Codex) })
		_ = r.Register(codex)
		userSettings := ""
		runtimeRoot := ""
		if home, err := userHomeDir(); err == nil && home != "" {
			userSettings = filepath.Join(home, ".gemini", "antigravity-cli", "settings.json")
			runtimeRoot = filepath.Join(home, ".cache", "TheOne", "antigravity-runtime")
		}
		_ = r.Register(antigravity.New(antigravity.Config{
			Lookup: lookup, OnChange: a.signalProviderUpdate,
			OnHistoryChanged: func() { a.signalHistoryChanged(provider.Antigravity) },
			UserSettingsPath: userSettings,
			OnError:          func(err error) { a.log("清理 Antigravity 临时文件失败: " + err.Error()) },
			TempRoot:         runtimeRoot,
			OnIdentity:       a.noteAntigravityReviewIdentity,
		}))
	}
	return r
}

func (a *App) startAgentPTY(token string, id provider.ID, ref *provider.SessionRef, dir string) error {
	return a.startAgentPTYWithReview(token, id, ref, dir, nil)
}

func (a *App) startAgentPTYWithReview(token string, id provider.ID, ref *provider.SessionRef, dir string, review *reviewLaunchOptions) error {
	// Capture startup intent before any newly opened terminal can persist a
	// different live set, including a manually created temporary session.
	a.lifecycle.mu.Lock()
	_, startupErr := a.captureStartupRestoreReferencesLocked()
	a.lifecycle.mu.Unlock()
	if startupErr != nil {
		a.log("读取启动恢复清单失败: " + startupErr.Error())
	}
	if id == provider.Antigravity {
		return a.startAntigravityPTYWithReview(token, ref, dir, nil, nil, review)
	}
	runtimeCtx := a.runtimeContext()
	a.launch.mu.Lock()
	defer a.launch.mu.Unlock()
	_, _, closed := a.lifecycle.launchSnapshot()
	if closed {
		return errors.New("应用已关闭，无法启动终端")
	}
	if err := a.checkLaunchDeletion(ref); err != nil {
		return err
	}
	if ref != nil && a.terms.IsRunning(token) {
		if !a.agentRuntimeMatches(token, *ref) {
			return errors.New("此终端已切换会话，请先关闭再恢复原会话")
		}
		return nil
	}
	spec, err := a.providers.PrepareLaunch(runtimeCtx, id, provider.OpenRequest{Ref: ref, Dir: dir, RuntimeToken: token, RuntimeContext: runtimeCtx})
	if err != nil {
		return err
	}
	command, err := a.prepareAgentLaunchCommand(id, &spec, review)
	if err == nil {
		err = a.startPreparedAgentPTY(token, id, command, dir, spec, review != nil)
	}
	if err != nil && spec.Close != nil {
		spec.Close()
	}
	if err == nil && id == provider.Codex {
		// A fast native reply can arrive before Manager registers the PTY.
		a.codexStatusLocked(a.runtimeContext(), false)
		a.signalProviderUpdate()
	}
	return err
}

// The launch lock orders status snapshots with starts and shutdown. Do not
// call this from a transport observer: PTY startup also owns Manager's lock.
func (a *App) codexStatusLocked(ctx context.Context, force bool) []agent.AgentInfo {
	a.confirmClaudeReviewsLocked()
	confirmed := map[string]bool{}
	if p, err := a.providers.Lookup(provider.Codex); err == nil {
		if source, ok := p.(provider.RestorableSource); ok {
			ids, err := source.RestorableSessions(ctx, force)
			if err != nil {
				a.log("确认 Codex 原生会话保存失败: " + err.Error())
			}
			for _, id := range ids {
				confirmed["codex:"+id] = true
			}
		}
	}
	list, warnings := a.providers.StatusExcept(ctx, provider.Claude)
	for _, warning := range warnings {
		a.log(warning.Error())
	}
	for i := range list {
		info := &list[i]
		if info.Provider != string(provider.Codex) || info.RuntimeToken == "" || a.terms == nil || !a.terms.IsRunning(info.RuntimeToken) {
			continue
		}
		// Both binding and suppression require a genuine Codex runtime and
		// canonical target. A misclassified status must not suppress another
		// provider's saved identity or write a review association.
		if !isCodexRuntimeToken(info.RuntimeToken) || !isCodexSessionKey(info.SessionID) {
			info.Restorable = false
			continue
		}
		if !confirmed[info.SessionID] {
			if err := a.terms.UnbindIdentity(info.RuntimeToken); err != nil {
				a.log("保存 Codex 待确认状态失败: " + err.Error())
			}
			continue
		}
		if strings.HasPrefix(info.RuntimeToken, "new-codex-review-") {
			if err := a.store.BindReviewRuntime(info.RuntimeToken, info.SessionID); err != nil {
				a.log("保存审核关联失败: " + err.Error())
				continue
			}
		}
		wasBound := a.terms.IsSession(info.RuntimeToken, info.SessionID)
		if err := a.terms.BindIdentity(info.RuntimeToken, info.SessionID, true); err != nil {
			if !a.terms.IsSession(info.RuntimeToken, info.SessionID) {
				_ = a.terms.UnbindIdentity(info.RuntimeToken)
			}
			a.log("绑定 Codex 原生会话失败: " + err.Error())
			continue
		}
		info.Restorable = true
		if !wasBound {
			a.signalHistoryChanged(provider.Codex)
		}
	}
	return list
}

func isCodexSessionKey(key string) bool {
	ref, err := provider.DecodeKey(key)
	return err == nil && ref.Provider == provider.Codex
}

func isCodexRuntimeToken(token string) bool {
	return strings.HasPrefix(token, "new-codex-") || isCodexSessionKey(token)
}

func (a *App) sealProviderRestoration() {
	if p, err := a.providers.Lookup(provider.Codex); err == nil {
		if sealer, ok := p.(provider.RestorationSealer); ok {
			sealer.SealRestoration()
		}
	}
}

func (a *App) beginProviderServices() {
	for _, id := range []provider.ID{provider.Codex, provider.Antigravity} {
		if p, err := a.providers.Lookup(id); err == nil {
			if service, ok := p.(provider.ServiceLifecycle); ok {
				service.BeginService()
			}
		}
	}
}
func (a *App) closeProviderServices() {
	for _, id := range []provider.ID{provider.Codex, provider.Antigravity} {
		if p, err := a.providers.Lookup(id); err == nil {
			if service, ok := p.(provider.ServiceLifecycle); ok {
				service.CloseService()
			}
		}
	}
}

func (a *App) signalProviderUpdate() {
	a.history.signalStatus()
}

func (h *historyNotifier) signalStatus() {
	select {
	case h.statusChanged <- struct{}{}:
	default:
	}
}

func (a *App) watchProviderUpdates(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-a.history.statusChanged:
			a.emitAgentUpdate(ctx)
		case <-a.history.historyChanged:
			a.emitHistoryChanged(ctx)
		}
	}
}

func (a *App) emitAgentUpdate(ctx context.Context) {
	// Only the update worker takes this lock; watcher callbacks merely queue.
	// Recheck lifecycle after waiting so an old worker cannot emit after exit.
	a.launch.mu.Lock()
	a.lifecycle.mu.Lock()
	current := a.lifecycle.ctx == ctx && ctx.Err() == nil
	watcher := a.lifecycle.watcher
	a.lifecycle.mu.Unlock()
	var list, others []agent.AgentInfo
	var antigravityQuotaRevision uint64
	if current && watcher != nil {
		list = watcher.Snapshot()
		others = a.codexStatusLocked(ctx, false)
		list = append(list, others...)
		p, _ := a.providers.Lookup(provider.Antigravity)
		if source, ok := p.(interface{ QuotaRevision() uint64 }); ok {
			antigravityQuotaRevision = source.QuotaRevision()
		}
	}
	a.launch.mu.Unlock()
	if current && watcher != nil {
		// Only Codex has a verified completion event. Other native providers
		// still update UI/approval attention, without inheriting its source.
		codex := make([]agent.AgentInfo, 0, len(others))
		for _, info := range others {
			if info.Provider == string(provider.Codex) {
				codex = append(codex, info)
			}
		}
		a.observeNotificationSource(ctx, "codex", codex)
		runtime.EventsEmit(ctx, "agents:update", list, antigravityQuotaRevision)
	}
}

// ListAgentProviders describes the capabilities available in TheOne.
func (a *App) ListAgentProviders() []provider.Descriptor {
	descriptors := a.providers.Descriptors()
	for i := range descriptors {
		d := &descriptors[i]
		if d.ID == provider.Antigravity {
			d.HasLocalRename = !d.HasRename
		}
	}
	return descriptors
}

func (a *App) GetAgents() []agent.AgentInfo {
	list, warnings := a.providers.StatusOnly(a.runtimeContext(), provider.Claude)
	for _, warning := range warnings {
		a.log(warning.Error())
	}
	a.launch.mu.Lock()
	others := a.codexStatusLocked(a.runtimeContext(), false)
	a.launch.mu.Unlock()
	out := []agent.AgentInfo{}
	for _, info := range list {
		if info.Provider == string(provider.Claude) {
			out = append(out, info)
		}
	}
	return append(out, others...)
}
