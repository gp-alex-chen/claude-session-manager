package claude

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func ReadReviewText(parent context.Context, lookPath func(string) (string, error), id, dir string) (provider.ReviewText, error) {
	if !provider.ValidUUID(id) {
		return provider.ReviewText{}, errors.New("Claude 会话标识无效")
	}
	var result provider.ReviewText
	payload := map[string]string{"operation": "read", "sessionId": id, "dir": dir}
	_, failure := runClaudeHelper(parent, lookPath, 15*time.Second, payload, 256<<10, 0, "会话内容超过读取上限", &result)
	if failure != nil {
		switch failure.stage {
		case claudeHelperLookup:
			return provider.ReviewText{}, errors.New("读取 Claude 回复需要 Node.js")
		case claudeHelperEncode, claudeHelperRun:
			return provider.ReviewText{}, fmt.Errorf("读取 Claude 最近回复失败: %w", failure.err)
		}
	}
	if failure != nil || result.Text == "" || len(result.Text) > 32<<10 {
		return provider.ReviewText{}, errors.New("Claude 返回的回复格式无效")
	}
	return result, nil
}
