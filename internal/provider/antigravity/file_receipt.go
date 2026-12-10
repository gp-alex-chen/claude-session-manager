package antigravity

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func extractAGFileReceipt(data []byte, text string) string {
	for _, line := range bytes.Split(data, []byte{'\n'}) {
		var step struct {
			Type    string `json:"type"`
			Source  string `json:"source"`
			Status  string `json:"status"`
			Index   int    `json:"step_index"`
			Content string `json:"content"`
		}
		if json.Unmarshal(line, &step) != nil || step.Type != "USER_INPUT" || step.Source != "USER_EXPLICIT" || step.Status != "DONE" {
			continue
		}
		content, ok := strings.CutPrefix(step.Content, "<USER_REQUEST>\n")
		if !ok {
			continue
		}
		content, _, ok = strings.Cut(content, "\n</USER_REQUEST>")
		if ok && strings.Contains(content, text) {
			return fmt.Sprintf("step:%d", step.Index)
		}
	}
	return ""
}

// Only the documented CLI transcript for this already-confirmed native UUID
// is inspected. No session enumeration or unrelated history is read.
func (p *Adapter) FileInstructionReceipt(id, text string) string {
	if !provider.ValidUUID(id) || strings.TrimSpace(text) == "" {
		return ""
	}
	data, err := p.readTranscriptTail(id, 2<<20)
	if err != nil {
		return ""
	}
	return extractAGFileReceipt(data, text)
}
