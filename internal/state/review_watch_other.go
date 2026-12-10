//go:build !windows

package state

import (
	"context"
	"errors"
)

func (s *Store) WatchReviewChanges(context.Context) (<-chan struct{}, error) {
	return nil, errors.New("review change notifications are unavailable")
}
