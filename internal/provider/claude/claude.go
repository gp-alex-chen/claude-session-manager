package claude

import (
	"context"
	"errors"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/session"
	"github.com/gp-alex-chen/claude-session-manager/internal/usage"
)

// Adapter delegates existing readers/watchers; those services retain ownership
// of their caches and lifecycle. This adapter never owns application state.
type Adapter struct {
	History        func() ([]*session.Session, error)
	FreshHistory   func() ([]*session.Session, error)
	DeleteNative   func(context.Context, string, string) error
	GetStatus      func(context.Context) []agent.AgentInfo
	GetUsage       func(string, string) usage.Summary
	RenameNative   func(context.Context, string, string, string) error
	GetQuota       func(context.Context) (provider.QuotaSnapshot, error)
	ReadText       func(context.Context, string, string) (provider.ReviewText, error)
	ReadTranscript func(context.Context, string, string) (provider.ConversationTranscript, error)
}

func (p *Adapter) ReadReviewText(ctx context.Context, id, dir string) (provider.ReviewText, error) {
	if p.ReadText == nil {
		return provider.ReviewText{}, errors.New("Claude 会话内容读取不可用")
	}
	return p.ReadText(ctx, id, dir)
}

func (p *Adapter) ReadConversationTranscript(ctx context.Context, id, dir string) (provider.ConversationTranscript, error) {
	if p.ReadTranscript == nil {
		return provider.ConversationTranscript{}, errors.New("Claude 会话导出不可用")
	}
	return p.ReadTranscript(ctx, id, dir)
}

func (p *Adapter) AccountQuota(ctx context.Context) (provider.QuotaSnapshot, error) {
	if p.GetQuota == nil {
		return provider.QuotaSnapshot{Status: "unsupported", Message: "Claude 额度查询不可用"}, nil
	}
	return p.GetQuota(ctx)
}

func (p *Adapter) Rename(ctx context.Context, id, name string) error {
	if err := p.ValidateSessionID(id); err != nil {
		return err
	}
	if !provider.ValidUUID(id) {
		return errors.New("Claude 原生重命名需要有效的会话 UUID")
	}
	if p.RenameNative == nil || p.History == nil {
		return errors.New("Claude 原生重命名不可用")
	}
	list, err := p.History()
	for _, s := range list {
		if s != nil && s.ID == id {
			return p.RenameNative(ctx, id, name, s.Dir)
		}
	}
	if err != nil {
		return err
	}
	return errors.New("未找到 Claude 会话，无法重命名")
}

func (p *Adapter) Descriptor() provider.Descriptor {
	return provider.Descriptor{ID: provider.Claude, Name: "Claude", ShortName: "Claude", NewSessionRestorable: true,
		HasCompletionSignal: true, HasProjectUsage: true, FileSendMode: provider.FileSendManual, CompletionMode: provider.CompletionStateDiff,
		StatusKeyMode: provider.StatusKeySession, StatusMode: provider.StatusModeBasic}
}
func (p *Adapter) ValidateSessionID(id string) error { return session.ValidateID(id) }
func (p *Adapter) PrepareLaunch(_ context.Context, req provider.OpenRequest) (provider.LaunchSpec, error) {
	spec := provider.LaunchSpec{Command: "claude"}
	if req.Ref != nil {
		if req.Ref.Provider != provider.Claude {
			return spec, errors.New("session belongs to another agent")
		}
		if err := p.ValidateSessionID(req.Ref.ID); err != nil {
			return spec, err
		}
		spec.Args = []string{"-r", req.Ref.ID}
		ref := *req.Ref
		spec.Identity = &ref
	}
	return spec, nil
}
func (p *Adapter) ListSessions(context.Context) ([]provider.Session, error) {
	return listClaudeSessions(p.History)
}

func (p *Adapter) ListFreshSessions(ctx context.Context) ([]provider.Session, error) {
	if p.FreshHistory == nil {
		return p.ListSessions(ctx)
	}
	return listClaudeSessions(p.FreshHistory)
}

func listClaudeSessions(history func() ([]*session.Session, error)) ([]provider.Session, error) {
	if history == nil {
		return nil, nil
	}
	list, err := history()
	var out []provider.Session
	for _, s := range list {
		out = append(out, provider.Session{Ref: provider.SessionRef{Provider: provider.Claude, ID: s.ID}, Dir: s.Dir, Name: session.DisplayName(s), Time: s.Time})
	}
	return out, err
}
func (p *Adapter) Status(ctx context.Context) ([]agent.AgentInfo, error) {
	if p.GetStatus == nil {
		return nil, errors.New("Claude status unavailable")
	}
	return p.GetStatus(ctx), nil
}
func (p *Adapter) Usage(_ context.Context, id, dir string) (usage.Summary, error) {
	if p.GetUsage == nil {
		return usage.Summary{}, errors.New("Claude usage unavailable")
	}
	return p.GetUsage(id, dir), nil
}

// Snapshot is the explicit in-memory status projection.
func (p *Adapter) Snapshot(ctx context.Context) ([]agent.AgentInfo, error) { return p.Status(ctx) }
