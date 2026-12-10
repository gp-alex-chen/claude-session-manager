package claude

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func (p *Adapter) NativeDeleteCapability(context.Context) (provider.NativeDeleteCapability, error) {
	return provider.NativeDeleteCapability{Supported: p.DeleteNative != nil}, nil
}
func (p *Adapter) DeleteNativeSession(ctx context.Context, id, dir string) error {
	if !provider.ValidUUID(id) || p.DeleteNative == nil {
		return errors.New("Claude 原生删除不可用或会话 ID 无效")
	}
	return p.DeleteNative(ctx, id, dir)
}
func (p *Adapter) FindNativeSessionForDelete(ctx context.Context, id string) (provider.Session, bool, error) {
	if p.FreshHistory == nil {
		return provider.Session{}, false, errors.New("Claude 完整原生历史核验不可用")
	}
	list, err := p.FreshHistory()
	if err != nil {
		return provider.Session{}, false, err
	}
	for _, v := range list {
		if v != nil && v.ID == id {
			return provider.Session{Ref: provider.SessionRef{Provider: provider.Claude, ID: id}, Dir: v.Dir, Name: v.Name}, true, nil
		}
	}
	return provider.Session{}, false, nil
}
func Delete(parent context.Context, lookup func(string) (string, error), id, dir string) error {
	if !provider.ValidUUID(id) || strings.TrimSpace(dir) == "" {
		return errors.New("Claude 删除目标无效")
	}
	var result struct {
		SessionID string `json:"sessionId"`
		Deleted   bool   `json:"deleted"`
	}
	payload := map[string]string{"operation": "delete", "sessionId": id, "dir": dir}
	_, failure := runClaudeHelper(parent, lookup, 15*time.Second, payload, claudeHelperOutputLimit, claudeHelperOutputLimit, "Claude SDK 删除输出超过限制", &result)
	if failure != nil {
		switch failure.stage {
		case claudeHelperLookup:
			return fmt.Errorf("Claude 原生删除需要 Node.js: %w", failure.err)
		case claudeHelperEncode, claudeHelperRun:
			return fmt.Errorf("Claude SDK 删除未确认: %w", failure.err)
		}
	}
	if failure != nil || !result.Deleted || result.SessionID != id {
		return errors.New("Claude SDK 未确认目标会话的删除")
	}
	return nil
}
