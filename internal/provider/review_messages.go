package provider

import "context"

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
