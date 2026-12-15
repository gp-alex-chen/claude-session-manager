package claude

import (
	"context"
	"errors"
	"fmt"
	"strings"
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

// ReadConversationTranscript exports plain-text chronological user/assistant
// messages via the bundled official Claude Agent SDK offline session API.
func ReadConversationTranscript(parent context.Context, lookPath func(string) (string, error), id, dir string) (provider.ConversationTranscript, error) {
	if !provider.ValidUUID(id) {
		return provider.ConversationTranscript{}, errors.New("Claude 会话标识无效")
	}
	var result provider.ConversationTranscript
	payload := map[string]string{"operation": "export", "sessionId": id, "dir": dir}
	message, failure := runClaudeHelper(parent, lookPath, 20*time.Second, payload, claudeHelperOutputLimit, 64<<10, "Claude 会话导出超过读取上限", &result)
	if failure != nil {
		switch failure.stage {
		case claudeHelperLookup:
			return provider.ConversationTranscript{}, errors.New("导出 Claude 会话需要 Node.js")
		case claudeHelperEncode:
			return provider.ConversationTranscript{}, fmt.Errorf("导出 Claude 会话失败: %w", failure.err)
		case claudeHelperRun:
			if failure.contextErr != nil {
				return provider.ConversationTranscript{}, fmt.Errorf("导出 Claude 会话超时或取消: %w", failure.contextErr)
			}
			if message != "" {
				if len(message) > 1024 {
					message = message[:1024]
				}
				return provider.ConversationTranscript{}, fmt.Errorf("导出 Claude 会话失败: %s", message)
			}
			return provider.ConversationTranscript{}, fmt.Errorf("导出 Claude 会话失败: %w", failure.err)
		}
	}
	if failure != nil || len(result.Messages) == 0 {
		return provider.ConversationTranscript{}, errors.New("Claude 返回的会话格式无效")
	}
	cleaned := make([]provider.ConversationMessage, 0, len(result.Messages))
	for _, msg := range result.Messages {
		if msg.Role != "user" && msg.Role != "assistant" {
			continue
		}
		text := strings.TrimSpace(msg.Text)
		if text == "" {
			continue
		}
		cleaned = append(cleaned, provider.ConversationMessage{Role: msg.Role, Text: text})
	}
	if len(cleaned) == 0 {
		return provider.ConversationTranscript{}, errors.New("Claude 原生会话尚无可导出的对话内容")
	}
	result.Messages = cleaned
	return result, nil
}
