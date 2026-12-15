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
		ReadTranscript: func(ctx context.Context, id, dir string) (provider.ConversationTranscript, error) {
			return claudeprovider.ReadConversationTranscript(ctx, a.lookPath, id, dir)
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
		codex := codexprovider.NewSharedLive(lookup, nil, a.store)
		codex.SetEventSink(a.acceptProviderEvent)
		_ = r.Register(codex)
		userSettings := ""
		runtimeRoot := ""
		if home, err := userHomeDir(); err == nil && home != "" {
			userSettings = filepath.Join(home, ".gemini", "antigravity-cli", "settings.json")
			runtimeRoot = filepath.Join(home, ".cache", "TheOne", "antigravity-runtime")
		}
		_ = r.Register(antigravity.New(antigravity.Config{
			Lookup: lookup, EventSink: a.acceptProviderEvent,
			UserSettingsPath: userSettings,
			OnError:          func(err error) { a.log("清理 Antigravity 临时文件失败: " + err.Error()) },
			TempRoot:         runtimeRoot,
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
	var earlyIdentity *identityReconcileState
	a.launch.mu.Lock()
	defer func() {
		a.launch.mu.Unlock()
		// A native identity already observed during PTY startup gets the same
		// initial confirmation opportunity as before. Neither other launches
		// nor the state projection wait behind its external history query.
		if earlyIdentity != nil {
			a.reconcileIdentities(runtimeCtx, earlyIdentity, false)
		}
	}()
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
	req := provider.OpenRequest{Ref: ref, Dir: dir, RuntimeToken: token, RuntimeContext: runtimeCtx}
	if id == provider.Codex {
		req.ReviewFeedback = a.reviewToolForLaunch(id, ref, dir, review)
	}
	spec, err := a.providers.PrepareLaunch(runtimeCtx, id, req)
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
	if err == nil {
		if review != nil && id == provider.Claude {
			a.trackClaudeReview(review.record)
		}
		// A native reply can precede Manager's PTY registration. Always kick after
		// successful registration too; the reconciliation itself runs outside this lock.
		if id == provider.Codex {
			s := a.identityState()
			a.signalProviderUpdate()
			source, _ := a.codexIdentitySources()
			if source != nil && a.terms.IsRunning(token) {
				for _, identity := range source.RestorationIdentities() {
					if identity.RuntimeToken == token {
						earlyIdentity = s
						break
					}
				}
			}
		}
	}
	return err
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
	a.acceptProviderEvent(provider.Event{Kind: provider.EventStatusChanged})
}

func (a *App) emitAgentUpdate(ctx context.Context) bool {
	if !a.lifecycle.runningContext(ctx) {
		return false
	}
	list, succeeded := a.statusSnapshot(ctx)
	// Claude already has an ordered observer on every successful watcher fetch.
	// Other notification-capable providers observe their own successful projections,
	// including empty snapshots. A failed read must not reset their baseline.
	byProvider := make(map[provider.ID][]agent.AgentInfo, len(succeeded))
	for _, info := range list {
		id := provider.ID(info.Provider)
		byProvider[id] = append(byProvider[id], info)
	}
	for _, id := range succeeded {
		if id != provider.Claude {
			a.bridgeNotificationStatus(ctx, id, byProvider[id])
		}
	}
	return a.publishProviderEvent(ctx, "agents:update", list)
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
	list, _ := a.statusSnapshot(a.runtimeContext())
	return list
}
