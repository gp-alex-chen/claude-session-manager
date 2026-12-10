package antigravity

import (
	"context"
	"errors"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

const startupHistoryLifetime = 2 * time.Minute

type antigravityStartupHistory struct {
	owner    *Adapter
	bin      string
	sessions []provider.Session
	expires  time.Time
}

func (p *Adapter) ReadStartupHistory(ctx context.Context) ([]provider.Session, provider.StartupHistory, error) {
	bin, err := p.resolveExecutable()
	if err != nil {
		return nil, nil, err
	}
	list, err := p.readHistory(ctx, true, bin)
	if err != nil {
		return nil, nil, err
	}
	snapshot := &antigravityStartupHistory{owner: p, bin: bin, sessions: append([]provider.Session(nil), list...), expires: p.now().Add(startupHistoryLifetime)}
	return list, snapshot, nil
}
func (s *antigravityStartupHistory) PrepareLaunch(ctx context.Context, req provider.OpenRequest) (provider.LaunchSpec, error) {
	if s == nil || s.owner == nil {
		return provider.LaunchSpec{}, errors.New("启动恢复快照无效")
	}
	return s.owner.prepareLaunch(ctx, req, s)
}
