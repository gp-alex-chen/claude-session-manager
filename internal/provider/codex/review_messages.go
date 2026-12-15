package codex

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func (p *Live) VerifyReviewResume(ctx context.Context, id, dir string) error {
	if err := provider.ValidateRef(provider.SessionRef{Provider: provider.Codex, ID: id}); err != nil {
		return err
	}
	reader, ok := p.History.(interface {
		FindNativeSessionForDelete(context.Context, string) (provider.Session, bool, error)
	})
	if !ok {
		return errors.New("完整原生历史核验不可用")
	}
	session, found, err := reader.FindNativeSessionForDelete(ctx, id)
	if err != nil {
		return err
	}
	if !found || session.Ref.ID != id || session.Ref.Provider != provider.Codex || !strings.EqualFold(filepath.Clean(session.Dir), filepath.Clean(dir)) {
		return errors.New("原生会话不存在或项目目录不匹配")
	}
	return nil
}

func (p *Live) ReadReviewText(ctx context.Context, id, dir string) (provider.ReviewText, error) {
	reader, ok := p.History.(interface {
		ReadConversation(context.Context, string, string) (ReferencePage, error)
	})
	if !ok {
		return provider.ReviewText{}, errors.New("Codex 会话内容读取不可用")
	}
	page, err := reader.ReadConversation(ctx, id, "")
	if err != nil {
		return provider.ReviewText{}, err
	}
	for i := len(page.Messages) - 1; i >= 0; i-- {
		message := page.Messages[i]
		if message.Role == "assistant" && strings.TrimSpace(message.Text) != "" {
			return provider.ReviewText{Text: message.Text, SourceID: message.TurnID, Source: "Codex 最近回复", Truncated: page.Truncated}, nil
		}
	}
	return provider.ReviewText{}, errors.New("原生会话尚无可读取的回复")
}

func (p *Live) ReadConversationTranscript(ctx context.Context, id, _ string) (provider.ConversationTranscript, error) {
	if err := provider.ValidateRef(provider.SessionRef{Provider: provider.Codex, ID: id}); err != nil {
		return provider.ConversationTranscript{}, err
	}
	if reader, ok := p.History.(interface {
		ReadConversationTranscript(context.Context, string) (provider.ConversationTranscript, error)
	}); ok {
		return reader.ReadConversationTranscript(ctx, id)
	}
	reader, ok := p.History.(interface {
		ReadConversation(context.Context, string, string) (ReferencePage, error)
	})
	if !ok {
		return provider.ConversationTranscript{}, errors.New("Codex 会话内容读取不可用")
	}
	var pages [][]provider.ConversationMessage
	seen := make(map[string]struct{})
	cursor := ""
	totalBytes := 0
	truncated := false
	for pageNum := 0; pageNum < 20; pageNum++ {
		if err := ctx.Err(); err != nil {
			return provider.ConversationTranscript{}, err
		}
		page, err := reader.ReadConversation(ctx, id, cursor)
		if err != nil {
			return provider.ConversationTranscript{}, err
		}
		if page.Truncated {
			truncated = true
		}
		var msgs []provider.ConversationMessage
		for _, m := range page.Messages {
			if m.Role != "user" && m.Role != "assistant" {
				continue
			}
			text := strings.TrimSpace(m.Text)
			if text == "" {
				continue
			}
			if totalBytes+len(text) > codexTranscriptMaxBytes {
				truncated = true
				continue
			}
			totalBytes += len(text)
			msgs = append(msgs, provider.ConversationMessage{Role: m.Role, Text: text})
		}
		if len(msgs) > 0 {
			pages = append(pages, msgs)
		}
		if page.NextCursor == nil || *page.NextCursor == "" {
			break
		}
		next := *page.NextCursor
		if _, dup := seen[next]; dup {
			break
		}
		seen[next] = struct{}{}
		if totalBytes >= codexTranscriptMaxBytes || pageNum == 19 {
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

// This is a user-confirmed application delivery, not an agent-created grant.
// It shares referenceSend's native write gate and target reservation, without
// creating a second owner or granting an agent access to arbitrary sessions.
func (p *Live) SendReviewMessage(parent context.Context, id, dir, text string, beforeSend func() error) (provider.ReviewMessageReceipt, error) {
	if err := provider.ValidateRef(provider.SessionRef{Provider: provider.Codex, ID: id}); err != nil {
		return provider.ReviewMessageReceipt{}, err
	}
	if strings.TrimSpace(text) == "" || len(text) > 16<<10 || beforeSend == nil {
		return provider.ReviewMessageReceipt{}, errors.New("反馈消息无效")
	}
	target := p.uniqueReferenceTarget(id)
	if target == nil {
		return provider.ReviewMessageReceipt{}, errors.New("等待原会话连接就绪且唯一")
	}
	target.mu.Lock()
	relay := target.relay
	target.mu.Unlock()
	if relay == nil {
		return provider.ReviewMessageReceipt{}, errors.New("原会话需重新打开以启用消息接收")
	}
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	held, reserved := false, false
	var revision uint64
	guard := func() error {
		p.referenceMu.Lock()
		held = true
		fail := func(err error) error { held = false; p.referenceMu.Unlock(); return err }
		if p.uniqueReferenceTarget(id) != target {
			return fail(errors.New("原会话连接已变化或不唯一，反馈未发送"))
		}
		target.mu.Lock()
		defer target.mu.Unlock()
		if !target.referencesReadyLocked() || target.id != id || !strings.EqualFold(filepath.Clean(target.dir), filepath.Clean(dir)) {
			return fail(errors.New("原会话身份或目录已变化，反馈未发送"))
		}
		if target.state != "idle" || len(target.nativeTurns) > 0 || target.internalSend {
			return fail(provider.ErrReviewTargetBusy)
		}
		if err := beforeSend(); err != nil {
			return fail(err)
		}
		target.internalSend = true
		revision = target.turnRevision
		target.state = "working"
		reserved = true
		return nil
	}
	var response struct {
		Turn struct{ ID string } `json:"turn"`
	}
	err := relay.call(ctx, "turn/start", map[string]any{"threadId": id, "input": []any{map[string]any{"type": "text", "text": text}}}, &response, guard, func() {
		if held {
			held = false
			p.referenceMu.Unlock()
		}
	})
	if err == nil && response.Turn.ID == "" {
		err = errors.New("未返回接收任务标识，结果未知，禁止自动重发")
	}
	if reserved {
		target.mu.Lock()
		target.internalSend = false
		if err != nil && target.id == id && target.turnRevision == revision {
			target.state = "unknown"
		}
		target.mu.Unlock()
		p.notify()
	}
	return provider.ReviewMessageReceipt{TurnID: response.Turn.ID}, err
}
