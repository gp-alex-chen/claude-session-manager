package codex

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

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

const (
	codexTranscriptPageLimit = 20
	codexTranscriptMaxPages  = 10
	codexTranscriptMaxBytes  = 512 << 10
	codexTranscriptMsgLimit  = 32 << 10
)

// ReadConversationTranscript paginates thread/turns/list inside a single Codex
// app-server session and returns chronological plain-text user/assistant turns.
func (c *RPC) ReadConversationTranscript(parent context.Context, id string) (provider.ConversationTranscript, error) {
	if err := provider.ValidateRef(provider.SessionRef{Provider: provider.Codex, ID: id}); err != nil {
		return provider.ConversationTranscript{}, err
	}
	return withCodexSession(c, parent, 30*time.Second, "theone_session_export", func(ctx context.Context, rpc *rpc.Session) (provider.ConversationTranscript, error) {
		return readCodexTranscriptPages(ctx, rpc, id)
	})
}

func readCodexTranscriptPages(ctx context.Context, rpc *rpc.Session, id string) (provider.ConversationTranscript, error) {
	var pages [][]provider.ConversationMessage
	seenCursors := make(map[string]struct{})
	cursor := ""
	totalBytes := 0
	truncated := false
	for pageNum := 0; pageNum < codexTranscriptMaxPages; pageNum++ {
		if err := ctx.Err(); err != nil {
			return provider.ConversationTranscript{}, err
		}
		params := map[string]any{"threadId": id, "limit": codexTranscriptPageLimit, "sortDirection": "desc", "itemsView": "full"}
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
			return provider.ConversationTranscript{}, err
		}
		if page.Data == nil {
			return provider.ConversationTranscript{}, errors.New("Codex 未返回会话历史页；请确认 CLI 支持 thread/turns/list")
		}
		var msgs []provider.ConversationMessage
		for i := len(page.Data) - 1; i >= 0; i-- {
			turn := page.Data[i]
			for _, item := range turn.Items {
				role, text := "", ""
				switch item.Type {
				case "userMessage":
					role = "user"
					var parts []string
					for _, part := range item.Content {
						if part.Type == "text" && strings.TrimSpace(part.Text) != "" {
							parts = append(parts, part.Text)
						}
					}
					text = strings.Join(parts, "\n")
				case "agentMessage":
					role = "assistant"
					text = item.Text
				default:
					continue
				}
				text = strings.TrimSpace(text)
				if text == "" {
					continue
				}
				if len(text) > codexTranscriptMsgLimit {
					text = truncateCodexUTF8(text, codexTranscriptMsgLimit)
					truncated = true
				}
				if totalBytes+len(text) > codexTranscriptMaxBytes {
					truncated = true
					continue
				}
				totalBytes += len(text)
				msgs = append(msgs, provider.ConversationMessage{Role: role, Text: text})
			}
		}
		if len(msgs) > 0 {
			pages = append(pages, msgs)
		}
		if page.NextCursor == nil || *page.NextCursor == "" {
			break
		}
		next := *page.NextCursor
		if len(next) > 4096 {
			truncated = true
			break
		}
		if _, dup := seenCursors[next]; dup {
			break
		}
		seenCursors[next] = struct{}{}
		if totalBytes >= codexTranscriptMaxBytes || pageNum == codexTranscriptMaxPages-1 {
			truncated = true
			break
		}
		cursor = next
	}
	var ordered []provider.ConversationMessage
	for i := len(pages) - 1; i >= 0; i-- {
		ordered = append(ordered, pages[i]...)
	}
	if len(ordered) == 0 {
		return provider.ConversationTranscript{}, errors.New("Codex 原生会话尚无可导出的对话内容")
	}
	return provider.ConversationTranscript{Messages: ordered, Truncated: truncated}, nil
}

func truncateCodexUTF8(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	text = text[:limit]
	for len(text) > 0 && !utf8.ValidString(text) {
		text = text[:len(text)-1]
	}
	return text
}
