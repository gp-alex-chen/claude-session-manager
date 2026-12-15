package app

import (
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func TestReviewToolInstructionsAreScopedToSupportedReviewersAndParents(t *testing.T) {
	for _, parent := range []provider.ID{provider.Codex, provider.Antigravity} {
		for kind, want := range map[provider.ID]string{provider.Codex: "theone_review", provider.Antigravity: "THEONE_EXECUTABLE"} {
			_, _, rec, _ := reviewToolFixtureFor(t, parent, kind)
			text := reviewPublicationInstruction(rec, rec.ReportPath)
			if !strings.Contains(text, want) || !strings.Contains(text, "report.ready.json") || !strings.Contains(text, "授权") || !strings.Contains(text, "submitted") {
				t.Fatal(parent, kind, text)
			}
		}
	}
	for kind, want := range map[provider.ID]string{provider.Codex: "theone_review", provider.Antigravity: "THEONE_EXECUTABLE"} {
		_, _, rec, _ := reviewToolFixtureFor(t, provider.Codex, kind)
		rec.ParentID = "01900000-0000-7000-8000-000000000001"
		text := reviewPublicationInstruction(rec, rec.ReportPath)
		if strings.Contains(text, want) {
			t.Fatal("unsupported Claude recipient prompted for auto-send:", text)
		}
		if !strings.Contains(text, "审核结果与反馈") {
			t.Fatal("unsupported recipient missing manual feedback guidance:", text)
		}
	}
}
