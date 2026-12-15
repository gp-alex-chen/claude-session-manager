package app

import (
	"context"
	"errors"
	"strings"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
)

func (a *App) attachReviewCLI(parent context.Context, token string, spec *provider.LaunchSpec, submit reviewtool.Submit) error {
	p, err := a.providers.Lookup(provider.Antigravity)
	if err != nil {
		return err
	}
	source, ok := p.(interface {
		ReviewCaller(string, int, uint32) (string, func() error, error)
	})
	if !ok {
		return nil
	}
	var executable string
	for _, entry := range spec.Env {
		if path, ok := strings.CutPrefix(entry, "THEONE_AGY_HOST="); ok {
			executable = path
		}
	}
	if executable == "" {
		return errors.New("未配置 TheOne 审核助手")
	}
	ctx, cancel := context.WithCancel(parent)
	pipe, _, err := reviewtool.Listen(ctx, func(call context.Context, pid uint32, req reviewtool.Request) reviewtool.Result {
		ticket, err := a.terms.PrepareFileInput(token)
		if err != nil {
			return reviewtool.Result{Status: "rejected", Message: err.Error()}
		}
		id, check, err := source.ReviewCaller(token, ticket.RootPID, pid)
		if err != nil {
			return reviewtool.Result{Status: "rejected", Message: err.Error()}
		}
		return submit(call, "antigravity:"+id, req, check)
	})
	if err != nil {
		cancel()
		return err
	}
	spec.Env = append(spec.Env, "THEONE_EXECUTABLE="+executable, "THEONE_REVIEW_PIPE="+pipe)
	closeProvider := spec.Close
	spec.Close = func() {
		cancel()
		if closeProvider != nil {
			closeProvider()
		}
	}
	return nil
}
