package app

import (
	"context"
	"errors"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"time"
)

func (a *App) ListReviewModels(agent string) ([]provider.ReviewModel, error) {
	p, err := a.providers.Lookup(provider.ID(agent))
	if err != nil {
		return nil, err
	}
	source, ok := p.(provider.ReviewModelSource)
	if !ok {
		return nil, errors.New("该 Agent 未提供模型列表")
	}
	ctx, cancel := context.WithTimeout(a.runtimeContext(), 15*time.Second)
	defer cancel()
	return source.ListReviewModels(ctx)
}
