package antigravity

import (
	"testing"
)

func TestNativeDeleteAGCapabilityRequiresExactCommandAndYes(t *testing.T) {
	for _, help := range []string{"Usage: agy.exe models [flags]\n--yes", "Usage: agy conversations clean [flags] [id...]", "unknown subcommand: conversations"} {
		if supportsAGNativeDelete(help) {
			t.Fatal("unsafe capability", help)
		}
	}
	if !supportsAGNativeDelete("Usage: agy.exe conversations clean [flags] [id...]\n --yes Skip confirmation") {
		t.Fatal("valid command rejected")
	}
}
