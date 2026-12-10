//go:build !windows

package state

import (
	"context"

	"github.com/gp-alex-chen/claude-session-manager/internal/winwatch"
)

func (s *Store) WatchReviewChanges(ctx context.Context) (<-chan struct{}, error) {
	return winwatch.WatchDir(ctx, s.dir, nil)
}
