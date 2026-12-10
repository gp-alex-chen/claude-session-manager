//go:build windows && integration

package provider

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider/rpc"
	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

// Capability probing executes only --version and --help, never a deletion or
// a native history query. The stream regression is covered by ordinary tests.
func TestAntigravityNativeDeleteCapabilityIntegration(t *testing.T) {
	p := NewAntigravity(AntigravityConfig{})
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

// Real native deletion is exercised only in a new synthetic CODEX_HOME with
// credentials removed. No model turn, user history or account is involved.
func TestCodexNativeDeleteSyntheticHistoryIntegration(t *testing.T) {
	for _, archived := range []bool{false, true} {
		name := "active"
		if archived {
			name = "archived"
		}
		t.Run(name, func(t *testing.T) {
			bin, home, project, id, env := codexIntegrationFixture(t)
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			c := &CodexRPC{Open: func(ctx context.Context) (io.ReadWriteCloser, error) { return openCodexRPCProcess(ctx, bin, env) }}
			files, err := filepath.Glob(filepath.Join(home, "sessions", "*", "*", "*", "*.jsonl"))
			if err != nil || len(files) != 1 {
				t.Fatal(files, err)
			}
			source, err := os.ReadFile(files[0])
			if err != nil {
				t.Fatal(err)
			}
			siblingID := "01900000-0000-7000-8000-000000000002"
			siblingPath := strings.ReplaceAll(files[0], id, siblingID)
			siblingBytes := []byte(strings.ReplaceAll(string(source), id, siblingID))
			if err := os.WriteFile(siblingPath, siblingBytes, 0600); err != nil {
				t.Fatal(err)
			}
			document := filepath.Join(project, "document.txt")
			if err := os.WriteFile(document, []byte("keep project document"), 0600); err != nil {
				t.Fatal(err)
			}
			// Native metadata mutation indexes legacy synthetic rollouts without
			// resuming a turn or starting an inference request.
			for _, fixtureID := range []string{id, siblingID} {
				if err := c.Rename(ctx, fixtureID, "Synthetic fixture"); err != nil {
					t.Fatal(err)
				}
			}
			if archived {
				conn, err := c.Open(ctx)
				if err != nil {
					t.Fatal(err)
				}
				defer conn.Close()
				r := rpc.NewSession(ctx, conn, rpc.SessionOptions{Protocol: "Codex", DropNotifications: true})
				var result map[string]any
				if err := r.Call("initialize", map[string]any{"clientInfo": map[string]string{"name": "TheOne-test", "version": "test"}}, &result); err != nil {
					t.Fatal(err)
				}
				if _, err := conn.Write([]byte("{\"method\":\"initialized\"}\n")); err != nil {
					t.Fatal(err)
				}
				if err := r.Call("thread/archive", map[string]string{"threadId": id}, &result); err != nil {
					t.Fatal(err)
				}
				_ = conn.Close()
			}
			if row, exists, err := c.FindNativeSessionForDelete(ctx, id); err != nil || !exists || row.Dir != project {
				t.Fatal(row, exists, err)
			}
			if err := c.DeleteNativeSession(ctx, id, project); err != nil {
				t.Fatal(err)
			}
			if _, exists, err := c.FindNativeSessionForDelete(ctx, id); err != nil || exists {
				t.Fatal("native target survived", exists, err)
			}
			if _, exists, err := c.FindNativeSessionForDelete(ctx, siblingID); err != nil || !exists {
				t.Fatal("sibling removed", exists, err)
			}
			if after, err := os.ReadFile(siblingPath); err != nil || string(after) != string(siblingBytes) {
				t.Fatal("sibling transcript changed", err)
			}
			if after, err := os.ReadFile(document); err != nil || string(after) != "keep project document" {
				t.Fatal("project document changed", err)
			}
		})
	}
}
