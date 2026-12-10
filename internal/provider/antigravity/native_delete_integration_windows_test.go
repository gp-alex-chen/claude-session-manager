//go:build windows && integration

package antigravity

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

// Capability probing executes only --version and --help, never a deletion or
// a native history query. The stream regression is covered by ordinary tests.
func TestAntigravityNativeDeleteCapabilityIntegration(t *testing.T) {
	p := New(Config{})
	bin, err := p.resolveExecutable()
	if err != nil {
		t.Skip("Antigravity CLI unavailable: " + err.Error())
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "--version")
	winproc.ConfigureHidden(cmd)
	cmd.Env = append(os.Environ(), antigravityDisableAutoUpdateEnv)
	version, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(version)) != "1.5.22" {
		t.Skip("capability fixture verified with agy 1.5.22; actual " + strings.TrimSpace(string(version)))
	}
	capability, err := p.NativeDeleteCapability(ctx)
	if err != nil || !capability.Supported {
		t.Fatal("native clean capability not detected", capability, err)
	}
}
