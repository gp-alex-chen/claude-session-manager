package provider

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"time"
)

type ReviewText struct {
	Text      string `json:"text"`
	SourceID  string `json:"sourceId,omitempty"`
	Source    string `json:"source"`
	Truncated bool   `json:"truncated"`
}

type ReviewTextSource interface {
	ReadReviewText(context.Context, string, string) (ReviewText, error)
}

type ReviewMessageReceipt struct {
	TurnID string
}

// beforeSend commits the durable journal only after the provider has reserved
// the exact idle target, immediately before the native mutation can be sent.
type ReviewMessageSender interface {
	SendReviewMessage(context.Context, string, string, string, func() error) (ReviewMessageReceipt, error)
}

type ReviewResumeVerifier interface {
	VerifyReviewResume(context.Context, string, string) error
}

func (p *CodexLive) VerifyReviewResume(ctx context.Context, id, dir string) error {
	if err := validateRef(SessionRef{Codex, id}); err != nil {
		return err
	}
	reader, ok := p.History.(interface {
		FindNativeSessionForDelete(context.Context, string) (Session, bool, error)
	})
	if !ok {
		return errors.New("完整原生历史核验不可用")
	}
	session, found, err := reader.FindNativeSessionForDelete(ctx, id)
	if err != nil {
		return err
	}
	if !found || session.Ref.ID != id || session.Ref.Provider != Codex || !strings.EqualFold(filepath.Clean(session.Dir), filepath.Clean(dir)) {
		return errors.New("原生会话不存在或项目目录不匹配")
	}
	return nil
}

func (p *CodexLive) ReadReviewText(ctx context.Context, id, dir string) (ReviewText, error) {
	reader, ok := p.History.(interface {
		ReadConversation(context.Context, string, string) (ReferencePage, error)
	})
	if !ok {
		return ReviewText{}, errors.New("Codex 会话内容读取不可用")
	}
	page, err := reader.ReadConversation(ctx, id, "")
	if err != nil {
		return ReviewText{}, err
	}
	for i := len(page.Messages) - 1; i >= 0; i-- {
		message := page.Messages[i]
		if message.Role == "assistant" && strings.TrimSpace(message.Text) != "" {
			return ReviewText{Text: message.Text, SourceID: message.TurnID, Source: "Codex 最近回复", Truncated: page.Truncated}, nil
		}
	}
	return ReviewText{}, errors.New("原生会话尚无可读取的回复")
}

// This is a user-confirmed application delivery, not an agent-created grant.
// It shares referenceSend's native write gate and target reservation, without
// creating a second owner or granting an agent access to arbitrary sessions.
func (p *CodexLive) SendReviewMessage(parent context.Context, id, dir, text string, beforeSend func() error) (ReviewMessageReceipt, error) {
	if err := validateRef(SessionRef{Codex, id}); err != nil {
		return ReviewMessageReceipt{}, err
	}
	if strings.TrimSpace(text) == "" || len(text) > 16<<10 || beforeSend == nil {
		return ReviewMessageReceipt{}, errors.New("反馈消息无效")
	}
	target := p.uniqueReferenceTarget(id)
	if target == nil {
		return ReviewMessageReceipt{}, errors.New("等待原会话连接就绪且唯一")
	}
	target.mu.Lock()
	relay := target.relay
	target.mu.Unlock()
	if relay == nil {
		return ReviewMessageReceipt{}, errors.New("原会话需重新打开以启用消息接收")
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
			return fail(errors.New("等待原会话空闲；执行、审批或身份切换期间不发送"))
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
	return ReviewMessageReceipt{TurnID: response.Turn.ID}, err
}
