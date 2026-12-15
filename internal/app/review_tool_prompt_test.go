package app

import (
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func TestReviewToolInstructionsAreScopedToSupportedReviewersAndParents(t *testing.T) {
	for kind, want := range map[provider.ID]string{provider.Codex: "theone_review", provider.Antigravity: "THEONE_EXECUTABLE"} {
		_, _, rec, _ := reviewToolFixture(t, kind)
		text := reviewPublicationInstruction(rec, rec.ReportPath)
		if !strings.Contains(text, want) || !strings.Contains(text, "report.ready.json") || !strings.Contains(text, "授权") {
			t.Fatal(text)
		}
		rec.ParentID = "antigravity:01900000-0000-7000-8000-000000000001"
		if strings.Contains(reviewPublicationInstruction(rec, rec.ReportPath), want) {
			t.Fatal("unsupported recipient prompted for auto-send")
		}
	}
}
