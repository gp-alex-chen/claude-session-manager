//go:build !windows

package winwatch

import (
	"context"
	"errors"
)

func WatchDir(ctx context.Context, directory string, match func(string) bool, options ...Options) (<-chan struct{}, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return nil, errors.New("directory change notifications are unavailable")
}
