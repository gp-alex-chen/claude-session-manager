package provider

type SessionReference struct {
	Reference string `json:"reference"`
	SessionID string `json:"sessionId"`
	Name      string `json:"name"`
}
