package provider

import (
	"context"
	"errors"
)

var ErrReviewTargetBusy = errors.New("请等待原会话空闲，执行、审批或身份切换期间无法发送")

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
