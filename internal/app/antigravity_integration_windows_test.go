//go:build windows && integration

package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/UserExistsError/conpty"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/antigravity"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

// Exercise both Windows watches and the public Wails read across a restart.
// A synthetic PTY and catalog keep this isolated from the installed CLI.
func TestAntigravitySessionUsageRestoreIntegration(t *testing.T) {
	a, store, _, root := testApp(t)
	const id = "01900000-0000-7000-8000-000000000001"
	const key = "antigravity:" + id
	const row = `{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","input_tokens":20,"cache_read_tokens":75,"output_tokens":5}` + "\n"
	path := filepath.Join(root, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(root, "agy.exe")
	if err := os.WriteFile(bin, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(row), 0600); err != nil {
		t.Fatal(err)
	}
	for iteration := 1; iteration <= 2; iteration++ {
		var snapshot string
		updates := make(chan provider.Event, 8)
		a.providers = a.newProviderRegistry(false)
		p := antigravity.New(antigravity.Config{
			Getenv: func(string) string { return root }, TempRoot: root, HelperExecutable: bin,
			Lookup:  func(string) (string, error) { return bin, nil },
			History: appAntigravityHistory{sessions: []provider.Session{{Ref: provider.SessionRef{Provider: provider.Antigravity, ID: id}, Dir: root}}},
			EventSink: func(e provider.Event) {
				if e.Kind == provider.EventUsageChanged {
					updates <- e
				}
			},
		})
		if err := a.providers.Register(p); err != nil {
			t.Fatal(err)
		}
		a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(_, _ string, _, _ int, env []string) (terminal.Pty, error) {
			for _, entry := range env {
				if value, ok := strings.CutPrefix(entry, "THEONE_AGY_SNAPSHOT="); ok {
					snapshot = value
				}
			}
			return newShutdownPty(), nil
		})
		defer a.Shutdown(context.Background())
		if iteration == 1 {
			if _, err := a.StartNewAgent("antigravity", root); err != nil {
				t.Fatal(err)
			}
		} else {
			refs := a.GetOpenSessionRefs()
			if len(refs) != 1 || refs[0].ID != key {
				t.Fatal("missing saved conversation", refs)
			}
			if _, err := a.StartSession(refs[0].ID, root); err != nil {
				t.Fatal(err)
			}
		}
		check := func(count int) {
			t.Helper()
			select {
			case event := <-updates:
				if event.SessionID != id || event.RuntimeToken == "" {
					t.Fatal(event)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("no usage update", count)
			}
			s := a.GetUsageSummary(key, root)
			if !s.SessionFound || s.SessionRequestCount != count || s.SessionTotal.TotalTokens() != int64(100*count) || s.Stale {
				t.Fatal("unexpected usage", count, s)
			}
		}
		if err := antigravity.WriteSnapshot(strings.NewReader(`{"agent_state":"idle","conversation_id":"`+id+`"}`), snapshot); err != nil {
			t.Fatal(err)
		}
		check(iteration)
		f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			t.Fatal(err)
		}
		_, err = f.WriteString(row)
		if closeErr := f.Close(); err != nil || closeErr != nil {
			t.Fatal(err, closeErr)
		}
		check(iteration + 1)
		a.Shutdown(context.Background())
		if iteration == 1 {
			a = NewAppWithStore(store)
		}
	}
}

// Explicit opt-in targets only a dedicated native test conversation. Terminal
// output is drained for VT negotiation and never logged or saved.
func TestAntigravityNormalExitReopensNativeConversationIntegration(t *testing.T) {
	bin, dir, id, host := os.Getenv("THEONE_AGY_LIVE_CLI"), os.Getenv("THEONE_AGY_LIVE_CWD"), os.Getenv("THEONE_AGY_LIVE_SESSION"), os.Getenv("THEONE_ANTIGRAVITY_TEST_HOST")
	if bin == "" || dir == "" || id == "" || host == "" {
		t.Skip("set explicit dedicated Antigravity CLI/CWD/SESSION/HOST fixtures")
	}
	key, err := provider.EncodeKey(provider.SessionRef{Provider: provider.Antigravity, ID: id})
	if err != nil {
		t.Fatal(err)
	}
	store := state.NewStore(t.TempDir())
	if err := store.SaveOpen([]string{key}); err != nil {
		t.Fatal(err)
	}
	for cycle := 0; cycle < 2; cycle++ {
		a := NewAppWithStore(store)
		a.debugLog = func(message string) { t.Log(message) }
		a.providers = a.newProviderRegistry(false)
		changed := make(chan struct{}, 1)
		p := antigravity.New(antigravity.Config{Lookup: func(string) (string, error) { return bin, nil }, HelperExecutable: host, TempRoot: t.TempDir(), OnChange: func() {
			select {
			case changed <- struct{}{}:
			default:
			}
		}})
		if err := a.providers.Register(p); err != nil {
			t.Fatal(err)
		}
		callbacks := terminal.Callbacks{Data: func(token, encoded string) {
			data, _ := base64.StdEncoding.DecodeString(encoded)
			for query, reply := range map[string]string{"\x1b[6n": "\x1b[1;1R", "\x1b[c": "\x1b[?1;2c", "\x1b]11;": "\x1b]11;rgb:1111/1111/1111\x1b\\"} {
				if strings.Contains(string(data), query) {
					a.TermWrite(token, base64.StdEncoding.EncodeToString([]byte(reply)))
				}
			}
		}}
		a.terms = terminal.NewManagerWithStart(callbacks, store.SaveOpen, func(command, workDir string, cols, rows int, env []string) (terminal.Pty, error) {
			for _, entry := range env {
				if path, ok := strings.CutPrefix(entry, "THEONE_AGY_SETTINGS="); ok {
					data, err := os.ReadFile(path)
					if err != nil {
						return nil, err
					}
					var settings map[string]any
					if err := json.Unmarshal(data, &settings); err != nil {
						return nil, err
					}
					settings["trustedWorkspaces"] = []string{dir}
					settings["altScreenMode"] = "always"
					settings["showTips"] = false
					data, err = json.Marshal(settings)
					if err != nil {
						return nil, err
					}
					if err = os.WriteFile(path, data, 0600); err != nil {
						return nil, err
					}
				}
			}
			command = strings.TrimSuffix(command, `"`) + ` -i "/usage""`
			return conpty.Start(command, conpty.ConPtyWorkDir(workDir), conpty.ConPtyDimensions(cols, rows), conpty.ConPtyEnv(env))
		})
		if cycle == 1 {
			refs := a.GetOpenSessionRefs()
			if len(refs) != 1 || refs[0].ID != key {
				t.Fatal("fresh app did not load the saved native reference")
			}
		}
		batch, err := a.BeginSessionRestore("antigravity")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := a.RestoreSession(batch.Token, key); err != nil {
			a.EndSessionRestore(batch.Token)
			t.Fatal(err)
		}
		// Ending the metadata lease must not stop the successfully launched TUI.
		a.EndSessionRestore(batch.Token)
		deadline := time.NewTimer(30 * time.Second)
		confirmed := false
		for !confirmed {
			list, _ := p.Status(context.Background())
			for _, info := range list {
				if info.SessionID == id && info.State != "unknown" {
					confirmed = true
				}
			}
			if confirmed {
				break
			}
			select {
			case <-changed:
			case <-deadline.C:
				a.TermKill(key)
				a.Shutdown(context.Background())
				t.Fatal("native TUI did not confirm the requested conversation")
			}
		}
		deadline.Stop()
		t.Logf("cycle %d: native TUI confirmed the exact dedicated conversation", cycle+1)
		if cycle == 1 {
			a.TermKill(key)
		}
		a.Shutdown(context.Background())
	}
	if refs := NewAppWithStore(store).GetOpenSessionRefs(); len(refs) != 0 {
		t.Fatal("explicitly closed native conversation was restored again")
	}
}
