//go:build integration && windows

package reviewtool

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

func TestReviewGUIExecutableFeedbackCLIIntegration(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	bin := filepath.Join(t.TempDir(), "TheOne 回传.exe")
	build := exec.CommandContext(ctx, "go", "build", "-tags", "webview2 production", "-ldflags", "-H windowsgui", "-o", bin, "../..")
	winproc.ConfigureHidden(build)
	if data, err := build.CombinedOutput(); err != nil {
		t.Fatal(err, string(data))
	}
	pipe, _, err := Listen(ctx, func(_ context.Context, pid uint32, req Request) Result {
		if pid == 0 || int(pid) == os.Getpid() {
			return Result{Status: "wrong process"}
		}
		return Result{Status: "accepted", Message: req.Feedback + req.Instruction + "🔍"}
	})
	if err != nil {
		t.Fatal(err)
	}
	const withFeedback = "& { $OutputEncoding=[Text.UTF8Encoding]::new($false); @{feedback='复核意见';instruction='只核对'} | ConvertTo-Json -Compress | & $env:THEONE_EXECUTABLE review feedback --json | Out-String }"
	for _, test := range []struct{ shell, command, expected string }{
		{"pwsh", "& $env:THEONE_EXECUTABLE review feedback | Out-String", ""},
		{"pwsh", withFeedback, "复核意见只核对"},
		{"powershell.exe", withFeedback, "复核意见只核对"},
	} {
		cmd := exec.CommandContext(ctx, test.shell, "-NoProfile", "-NonInteractive", "-Command", test.command)
		winproc.ConfigureHidden(cmd)
		cmd.Env = append(os.Environ(), "THEONE_EXECUTABLE="+bin, "THEONE_REVIEW_PIPE="+pipe)
		data, err := cmd.CombinedOutput()
		var got Result
		if err != nil || json.Unmarshal(data, &got) != nil || got.Status != "accepted" || got.Message != test.expected+"🔍" {
			t.Fatalf("%v %s %x", err, data, data)
		}
	}
}
