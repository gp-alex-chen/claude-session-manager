package codex

import (
	"context"
	"errors"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/rpc"
)

func (c *RPC) ReadConversation(parent context.Context, id, cursor string) (ReferencePage, error) {
	if err := provider.ValidateRef(provider.SessionRef{Provider: provider.Codex, ID: id}); err != nil {
		return ReferencePage{}, err
	}
	if len(cursor) > 4096 {
		return ReferencePage{}, errors.New("分页游标过长")
	}
	return withCodexSession(c, parent, 15*time.Second, "theone_referenced_history", func(_ context.Context, rpc *rpc.Session) (ReferencePage, error) {
		return readCodexReferenceConversation(rpc, id, cursor)
	})
}

func readCodexReferenceConversation(rpc *rpc.Session, id, cursor string) (ReferencePage, error) {
	params := map[string]any{"threadId": id, "limit": 5, "sortDirection": "desc", "itemsView": "full"}
	if cursor != "" {
		params["cursor"] = cursor
	}
	var page struct {
		Data []struct {
			ID    string
			Items []struct {
				Type    string
				Text    string
				Content []struct {
					Type string
					Text string
				}
			}
		}
		NextCursor *string
	}
	if err := rpc.Call("thread/turns/list", params, &page); err != nil {
		return ReferencePage{}, err
	}
	if page.Data == nil {
		return ReferencePage{}, errors.New("Codex 未返回会话历史页；请确认 CLI 支持 thread/turns/list")
	}
	result := ReferencePage{Messages: []ReferenceText{}, NextCursor: page.NextCursor}
	remaining := 48 << 10
	for i := len(page.Data) - 1; i >= 0; i-- {
		turn := page.Data[i]
		for _, item := range turn.Items {
			role, text := "", ""
			switch item.Type {
			case "userMessage":
				role = "user"
				for _, part := range item.Content {
					if part.Type == "text" {
						text += part.Text + "\n"
					}
				}
			case "agentMessage":
				role = "assistant"
				text = item.Text
			default:
				continue
			}
			runes := []rune(text)
			if len(runes) > remaining {
				runes = runes[:remaining]
				result.Truncated = true
			}
			remaining -= len(runes)
			if len(runes) > 0 {
				result.Messages = append(result.Messages, ReferenceText{Role: role, Text: string(runes), TurnID: turn.ID})
			}
		}
	}
	return result, nil
}
