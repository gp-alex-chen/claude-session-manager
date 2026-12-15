//go:build integration && windows

package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/UserExistsError/conpty"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/antigravity"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

func TestAGReviewFeedbackCLIIntegration(t *testing.T) {
	cli, host, root, project, _ := isolatedAGFileTest(t)
	ready := make(chan struct{})
	var requested atomic.Bool
	reply := make(chan string, 1)
	var once sync.Once
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Tools    json.RawMessage
			Contents json.RawMessage
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		part := map[string]any{"text": "LOCAL_COMPLETE"}
		if len(req.Tools) > 0 && strings.Contains(string(req.Contents), "THEONE_EXECUTABLE") {
			if !requested.Swap(true) {
				select {
				case <-ready:
				case <-r.Context().Done():
					return
				}
				part = map[string]any{"functionCall": map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "& $env:THEONE_EXECUTABLE review feedback | Out-String", "toolSummary": "Send synthetic feedback", "WaitMsBeforeAsync": 5000}}}
			} else {
				var messages []struct {
					Parts []struct {
						FunctionResponse struct {
							Name     string
							Response json.RawMessage
						}
					}
				}
				if err := json.Unmarshal(req.Contents, &messages); err != nil {
					t.Error(err)
				}
				for _, message := range messages {
					for _, part := range message.Parts {
						if part.FunctionResponse.Name == "run_command" {
							once.Do(func() { reply <- string(part.FunctionResponse.Response) })
						}
					}
				}
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		data, _ := json.Marshal(map[string]any{"candidates": []any{map[string]any{"content": map[string]any{"role": "model", "parts": []any{part}}, "finishReason": "STOP", "index": 0}}, "usageMetadata": map[string]any{"promptTokenCount": 10, "candidatesTokenCount": 4, "totalTokenCount": 14}})
		fmt.Fprintf(w, "data: %s\n\n", data)
	}))
	defer server.Close()
	t.Setenv("GOOGLE_GEMINI_BASE_URL", server.URL)
	store := state.NewStore(filepath.Join(root, "state"))
	a := NewAppWithStore(store)
	a.lifecycle.ctx = context.Background()
	a.debugLog = func(string) {}
	p := antigravity.New(antigravity.Config{Lookup: func(string) (string, error) { return cli, nil }, HelperExecutable: host, TempRoot: filepath.Join(root, "runtimes"), EventSink: a.acceptProviderEvent})
	target := &fileTaskProvider{kind: provider.Codex, token: "parent", dir: project, id: "01900000-0000-7000-8000-000000000001", state: "idle"}
	a.providers = provider.NewRegistry()
	if err := a.providers.Register(p); err != nil {
		t.Fatal(err)
	}
	if err := a.providers.Register(target); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	output := ""
	var trusted, approved atomic.Bool
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{Data: func(token, data string) {
		raw, _ := base64.StdEncoding.DecodeString(data)
		mu.Lock()
		output += string(raw)
		text := output
		mu.Unlock()
		if strings.Contains(text, "Do you trust the contents of this project?") && trusted.CompareAndSwap(false, true) {
			go a.terms.Write(token, []byte("\r"))
		}
		// Only approve this fixture's exact command once, inside its isolated profile.
		if strings.Contains(text, "& $env:THEONE_EXECUTABLE review feedback | Out-String") && strings.Contains(text, "1. Yes, run command") && approved.CompareAndSwap(false, true) {
			go a.terms.Write(token, []byte("\r"))
		}
	}}, store.SaveOpen, func(command, dir string, cols, rows int, env []string) (terminal.Pty, error) {
		if command == "fixture" {
			return newShutdownPty(), nil
		}
		return conpty.Start(command, conpty.ConPtyWorkDir(dir), conpty.ConPtyEnv(env), conpty.ConPtyDimensions(cols, rows))
	})
	defer a.terms.CloseAll()
	if err := a.terms.Start(target.token, "fixture", project); err != nil {
		t.Fatal(err)
	}
	rec, err := a.StartReviewSession(ReviewRequest{ParentID: "codex:" + target.id, ParentName: "Synthetic target", Provider: "antigravity", Dir: project, Requirement: "Review this synthetic fixture and return its report."})
	if err != nil {
		t.Fatal(err)
	}
	writePublicationFile(t, rec.ReportPath, "AG review")
	writePublicationReceipt(t, rec.ReportPath, rec.ID, state.ReviewTextHash("AG review"))
	close(ready)
	var response string
	select {
	case response = <-reply:
	case <-time.After(16 * time.Second):
		mu.Lock()
		defer mu.Unlock()
		t.Fatalf("AG did not call review tool. requested=%v, terminal ending: %s", requested.Load(), output[max(0, len(output)-1100):])
	}
	items, err := store.FileTasks()
	if err != nil || len(items) != 1 || items[0].Stage != "accepted" || items[0].Target != rec.ParentID || items[0].Path != rec.ReportPath {
		t.Fatal(items, err)
	}
	if !strings.Contains(response, "accepted") || !strings.Contains(response, items[0].ID) {
		t.Fatalf("missing native tool receipt: %s", response)
	}
}
