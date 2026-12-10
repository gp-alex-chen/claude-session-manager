package antigravity

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

// A subprocess fixture makes the stream/exit contract deterministic without
// installing a CLI or reading any native user history.
func TestAGNativeDeleteHelpFixture(t *testing.T) {
	if os.Getenv("THEONE_AGY_HELP_FIXTURE") != "1" {
		return
	}
	mode := os.Args[len(os.Args)-1]
	help := "Usage: agy.exe conversations clean [flags] [id...]\n\nFlags:\n  --yes Skip confirmation\n"
	switch mode {
	case "stdout":
		fmt.Fprint(os.Stdout, help)
	case "stderr", "failed":
		fmt.Fprint(os.Stderr, help)
	case "split":
		fmt.Fprint(os.Stdout, "Usage: agy.exe conversations clean [flags] [id...]\n")
		fmt.Fprint(os.Stderr, " --yes Skip confirmation\n")
	case "old":
		fmt.Fprintln(os.Stderr, "unknown subcommand: conversations")
	case "oversized":
		fmt.Fprint(os.Stderr, help+strings.Repeat("x", 2<<20))
	default:
		os.Exit(2)
	}
	if mode == "failed" {
		os.Exit(1)
	}
	os.Exit(0)
}

func TestNativeDeleteAGProbeAcceptsHelpOnEitherStreamAndRequiresSuccessfulBoundedResult(t *testing.T) {
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"stdout", "stderr", "split", "old", "failed", "oversized"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			cmd := exec.CommandContext(ctx, bin, "-test.run=^TestAGNativeDeleteHelpFixture$", "--", mode)
			cmd.Env = append(os.Environ(), "THEONE_AGY_HELP_FIXTURE=1")
			winproc.ConfigureHidden(cmd)
			capability, err := probeAGNativeDelete(ctx, cmd)
			want := mode == "stdout" || mode == "stderr" || mode == "split"
			if err != nil || capability.Supported != want {
				t.Fatal(mode, capability, err)
			}
			if !want && capability.Instructions == "" {
				t.Fatal("missing native manual fallback")
			}
		})
	}
}
