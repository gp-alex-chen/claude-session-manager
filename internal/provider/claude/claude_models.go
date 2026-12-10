package claude

import (
	"context"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func (*Adapter) ListReviewModels(context.Context) ([]provider.ReviewModel, error) {
	// Stable CLI aliases avoid pinning a version that may not exist on the user's
	// provider. Keep effort choices conservative across alias resolutions.
	return []provider.ReviewModel{
		{ID: "opus", Name: "Claude Opus", Efforts: []string{"low", "medium", "high"}},
		{ID: "sonnet", Name: "Claude Sonnet", Efforts: []string{"low", "medium", "high"}},
		{ID: "haiku", Name: "Claude Haiku", Efforts: []string{}},
	}, nil
}
