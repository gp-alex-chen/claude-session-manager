//go:build windows

package state

import (
	"context"
	"os"
	"strings"

	"github.com/gp-alex-chen/claude-session-manager/internal/winwatch"
)

func reviewDocumentName(filename string) bool { return strings.EqualFold(filename, "reviews.json") }

func (s *Store) WatchReviewChanges(ctx context.Context) (<-chan struct{}, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(s.dir, 0700); err != nil {
		return nil, err
	}
	return winwatch.WatchDir(ctx, s.dir, reviewDocumentName)
}
