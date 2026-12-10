package codex

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

type History interface {
	ListSessions(context.Context) ([]provider.Session, error)
}

// Adapter uses the CLI's public app-server API for metadata, never parses
// Codex's private transcript/database format. Mutations use public APIs too.
type Adapter struct {
	History         History
	mu              sync.Mutex
	cached          []provider.Session
	lastErr         error
	lastRead        time.Time
	historyRevision atomic.Uint64
	cachedRevision  uint64
	now             func() time.Time
}

func New(history History) *Adapter {
	return &Adapter{History: history, now: time.Now}
}
func (p *Adapter) AccountQuota(ctx context.Context) (provider.QuotaSnapshot, error) {
	if q, ok := p.History.(provider.QuotaProvider); ok {
		return q.AccountQuota(ctx)
	}
	return provider.QuotaSnapshot{Status: "unsupported", Message: "Codex 额度查询不可用"}, nil
}
func (p *Adapter) Descriptor() provider.Descriptor {
	return provider.Descriptor{ID: provider.Codex, Name: "Codex", ShortName: "Codex", UsagePush: true, HasCompletionSignal: true,
		FileSendMode: provider.FileSendRPC, CompletionMode: provider.CompletionNativeTurn,
		StatusKeyMode: provider.StatusKeyRuntime, StatusMode: provider.StatusModeRuntime}
}
func (p *Adapter) ValidateSessionID(id string) error {
	return provider.ValidateRef(provider.SessionRef{Provider: provider.Codex, ID: id})
}
func (p *Adapter) PrepareLaunch(_ context.Context, req provider.OpenRequest) (provider.LaunchSpec, error) {
	spec := provider.LaunchSpec{Command: "codex", Args: []string{"--no-daemon"}}
	if req.Ref != nil {
		if req.Ref.Provider != provider.Codex {
			return spec, errors.New("session belongs to another agent")
		}
		if err := p.ValidateSessionID(req.Ref.ID); err != nil {
			return spec, err
		}
		spec.Args = []string{"resume", req.Ref.ID, "--no-daemon"}
		ref := *req.Ref
		spec.Identity = &ref
	}
	return spec, nil
}
func (p *Adapter) ListSessions(ctx context.Context) ([]provider.Session, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.now()
	revision := p.historyRevision.Load()
	if revision == p.cachedRevision && !p.lastRead.IsZero() && now.Sub(p.lastRead) < 10*time.Second {
		return append([]provider.Session(nil), p.cached...), p.lastErr
	}
	if p.History == nil {
		return nil, nil
	}
	list, err := p.History.ListSessions(ctx)
	if err == nil {
		p.cached = append([]provider.Session(nil), list...)
	}
	p.lastRead = now
	p.cachedRevision = revision
	p.lastErr = err
	return append([]provider.Session(nil), p.cached...), err
}

func (p *Adapter) ListFreshSessions(ctx context.Context) ([]provider.Session, error) {
	p.invalidateHistory()
	return p.ListSessions(ctx)
}

func (p *Adapter) invalidateHistory() {
	p.historyRevision.Add(1)
}

func (p *Adapter) Rename(ctx context.Context, id, name string) error {
	if err := p.ValidateSessionID(id); err != nil {
		return err
	}
	renamer, ok := p.History.(provider.RenameProvider)
	if !ok {
		return errors.New("Codex 原生重命名不可用")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := renamer.Rename(ctx, id, name); err != nil {
		return err
	}
	for i := range p.cached {
		if p.cached[i].Ref.ID == id {
			p.cached[i].Name = name
		}
	}
	// Read through immediately; retain the successful native title if listing fails.
	p.lastRead = time.Time{}
	p.lastErr = nil
	return nil
}

func (p *Adapter) ReadResetCredits(ctx context.Context) (provider.QuotaSnapshot, error) {
	if source, ok := p.History.(provider.ResetCreditProvider); ok {
		return source.ReadResetCredits(ctx)
	}
	return provider.QuotaSnapshot{}, errors.New("当前 Codex 不支持重置卡")
}
func (p *Adapter) RedeemResetCredit(ctx context.Context, account, credit, key string, retry bool) (provider.ResetCreditRedemption, error) {
	if source, ok := p.History.(provider.ResetCreditProvider); ok {
		return source.RedeemResetCredit(ctx, account, credit, key, retry)
	}
	return provider.ResetCreditRedemption{}, errors.New("当前 Codex 不支持使用重置卡")
}
