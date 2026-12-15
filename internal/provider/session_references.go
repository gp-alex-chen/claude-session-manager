package provider

import "context"

type SessionReference struct {
	Reference string `json:"reference"`
	SessionID string `json:"sessionId"`
	Name      string `json:"name"`
}

// ConversationMessage is one normalized plain-text message ("user" or
// "assistant") extracted locally from an agent's official native history.
type ConversationMessage struct {
	Role string `json:"role"`
	Text string `json:"text"`
}

// ConversationTranscript holds chronological plain-text messages exported for
// a session reference snapshot without invoking any model.
type ConversationTranscript struct {
	Messages  []ConversationMessage `json:"messages"`
	Truncated bool                  `json:"truncated,omitempty"`
}

// ConversationReader exports plain-text multi-turn conversation history for a
// validated native session ID and optional workspace directory.
type ConversationReader interface {
	ReadConversationTranscript(ctx context.Context, id, dir string) (ConversationTranscript, error)
}
