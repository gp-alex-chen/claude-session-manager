//go:build windows && integration

package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/UserExistsError/conpty"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/antigravity"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
	"golang.org/x/sys/windows"
)

// Explicit opt-in only: real AG, isolated profile, fake credentials and a
// loopback Gemini service. No user conversation or external model is used.
func isolatedAGFileTest(t *testing.T) (string, string, string, string, string) {
	t.Helper()
	cli, host := os.Getenv("THEONE_AGY_FILE_TEST_CLI"), os.Getenv("THEONE_FILE_TASK_TEST_HOST")
	if !filepath.IsAbs(cli) || !filepath.IsAbs(host) {
		t.Skip("set THEONE_AGY_FILE_TEST_CLI and THEONE_FILE_TASK_TEST_HOST")
	}
	root := t.TempDir()
	profile := filepath.Join(root, "profile")
	project := filepath.Join(root, "project")
	os.MkdirAll(project, 0700)
	for _, key := range []string{"GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_GENAI_USE_VERTEXAI", "CLOUDSDK_CONFIG"} {
		t.Setenv(key, "")
	}
	for _, key := range []string{"HOME", "USERPROFILE"} {
		t.Setenv(key, profile)
	}
	for _, key := range []string{"APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME"} {
		dir := filepath.Join(root, key)
		os.MkdirAll(dir, 0700)
		t.Setenv(key, dir)
	}
	t.Setenv("GEMINI_API_KEY", "theone-isolated-fixture-key")
	t.Setenv("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
	cache := filepath.Join(profile, ".gemini", "antigravity-cli", "cache")
	os.MkdirAll(cache, 0700)
	os.WriteFile(filepath.Join(cache, "onboarding.json"), []byte(`{"consumerOnboardingComplete":true,"enterpriseOnboardingComplete":true,"onboardingComplete":true}`), 0600)
	os.WriteFile(filepath.Join(profile, ".gemini", "antigravity-cli", "settings.json"), []byte(`{"modelProvider":"gemini","model":"gemini-3.1-pro-high","agentMode":"plan","enableTerminalSandbox":false,"queuedMessages":"queue"}`), 0600)
	return cli, host, root, project, profile
}

func TestAGFileInstructionNativeExistingTerminalIntegration(t *testing.T) {
	cli, host, root, project, profile := isolatedAGFileTest(t)
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		data, _ := json.Marshal(map[string]any{"candidates": []any{map[string]any{"content": map[string]any{"role": "model", "parts": []any{map[string]any{"text": "PRIVATE_FIXTURE_THOUGHT", "thought": true}, map[string]any{"text": "LOCAL_FILE_TASK_COMPLETE"}}}, "finishReason": "STOP", "index": 0}}, "usageMetadata": map[string]any{"promptTokenCount": 10, "candidatesTokenCount": 4, "totalTokenCount": 14}})
		fmt.Fprintf(w, "data: %s\n\n", data)
		if flush, ok := w.(http.Flusher); ok {
			flush.Flush()
		}
	}))
	defer server.Close()
	t.Setenv("GOOGLE_GEMINI_BASE_URL", server.URL)
	store := state.NewStore(filepath.Join(root, "state"))
	a := NewAppWithStore(store)
	a.lifecycle.ctx = context.Background()
	a.debugLog = func(string) {}
	p := antigravity.New(antigravity.Config{Lookup: func(string) (string, error) { return cli, nil }, HelperExecutable: host, TempRoot: filepath.Join(root, "runtimes")})
	a.providers = provider.NewRegistry()
	if err := a.providers.Register(p); err != nil {
		t.Fatal(err)
	}
	var starts atomic.Int32
	var trusted atomic.Bool
	var warmed atomic.Bool
	var outputMu sync.Mutex
	output := ""
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{Data: func(token, data string) {
		raw, _ := base64.StdEncoding.DecodeString(data)
		outputMu.Lock()
		output += string(raw)
		trustPrompt := strings.Contains(output, "Do you trust the contents of this project?")
		inputPrompt := strings.Contains(output, "? for shortcuts")
		outputMu.Unlock()
		if trustPrompt && trusted.CompareAndSwap(false, true) {
			go a.terms.Write(token, []byte("\r"))
		}
		if inputPrompt && warmed.CompareAndSwap(false, true) {
			go a.terms.Write(token, []byte("Reply with INITIAL_FILE_TASK_READY.\r"))
		}
	}}, store.SaveOpen, func(command, dir string, cols, rows int, env []string) (terminal.Pty, error) {
		starts.Add(1)
		return conpty.Start(command, conpty.ConPtyWorkDir(dir), conpty.ConPtyEnv(env), conpty.ConPtyDimensions(cols, rows))
	})
	defer a.terms.CloseAll()
	token, err := a.StartNewAgent("antigravity", project)
	if err != nil {
		t.Fatal(err)
	}
	wait := func(label string, ready func() bool) {
		t.Helper()
		timer := time.NewTimer(45 * time.Second)
		defer timer.Stop()
		tick := time.NewTicker(30 * time.Millisecond)
		defer tick.Stop()
		for {
			if ready() {
				return
			}
			select {
			case <-timer.C:
				rows, _ := p.Status(context.Background())
				t.Logf("isolated AG status at timeout: %+v; model requests=%d", rows, requests.Load())
				entries, _ := os.ReadDir(filepath.Join(root, "runtimes"))
				for _, entry := range entries {
					if data, e := os.ReadFile(filepath.Join(root, "runtimes", entry.Name(), "snapshot.json")); e == nil {
						t.Logf("isolated %s/snapshot.json: %s", entry.Name(), data)
					}
				}
				outputMu.Lock()
				tail := output
				if len(tail) > 2500 {
					tail = tail[len(tail)-2500:]
				}
				outputMu.Unlock()
				t.Fatalf("%s timed out: %s", label, tail)
			case <-tick.C:
			}
		}
	}
	var key string
	idle := func() bool {
		rows, _ := p.Status(context.Background())
		for _, row := range rows {
			if row.RuntimeToken == token && row.IdentityConfirmed && row.State == "idle" {
				if key == "" {
					key = "antigravity:" + row.SessionID
				}
				return key == "antigravity:"+row.SessionID
			}
		}
		return false
	}
	wait("native idle identity", idle)
	var previousReply string
	wait("initial native reply text", func() bool {
		text, err := a.GetReviewHandoff(key, project)
		if err != nil || text.Text != "LOCAL_FILE_TASK_COMPLETE" {
			return false
		}
		previousReply = text.SourceID
		return previousReply != ""
	})
	material := filepath.Join(project, "中文 交付 & 复核.md")
	os.WriteFile(material, []byte("# Local review fixture\n"), 0600)
	review := state.ReviewSession{ID: "project-feedback", ParentID: key, ParentName: "A", RuntimeToken: "review-child", ChildID: "antigravity:01900000-0000-7000-8000-000000000002", Dir: project, Provider: "antigravity", Requirement: "check"}
	review.ReportPath, _ = reviewfs.Path(review.Dir, review.ID, "report.md")
	if err = a.store.PutReviewSession(review); err != nil {
		t.Fatal(err)
	}
	if _, err = reviewfs.Write(review.Dir, review.ID, "report.md", "# Review result\nCheck this finding.\n"); err != nil {
		t.Fatal(err)
	}
	report, err := a.CaptureReviewReport(review.ID)
	if err != nil {
		t.Fatal(err)
	}
	feedbackFile, err := a.SaveReviewFeedbackFile(ReviewFeedbackRequest{ReviewID: review.ID, ReportID: report.ID})
	if err != nil {
		t.Fatal(err)
	}
	if feedbackFile.Path != review.ReportPath {
		t.Fatal("blank opinions must send the report itself", feedbackFile)
	}
	for round := 0; round < 2; round++ {
		wait("native idle", idle)
		path, expectedHash := material, ""
		if round == 0 {
			path, expectedHash = feedbackFile.Path, feedbackFile.Hash
		}
		item, err := a.PrepareFileInstruction(FileInstructionRequest{Target: key, Path: path, ExpectedHash: expectedHash, Instruction: fmt.Sprintf("这是第 %d 轮复核，请读取任务文件。", round+1)})
		if err != nil {
			t.Fatal(err)
		}
		result, err := a.SendFileInstruction(item.ID, true)
		if err != nil || result.Stage != "submitted" {
			t.Fatal(result, err)
		}
		wait("native user-message receipt", func() bool {
			items, e := a.ListFileInstructions(key)
			if e != nil {
				t.Fatal(e)
			}
			for _, v := range items {
				if v.ID == item.ID {
					return v.Stage == "accepted" && v.Receipt == "native-transcript"
				}
			}
			return false
		})
		wait("latest native reply text", func() bool {
			text, err := a.GetReviewHandoff(key, project)
			if err != nil || text.Text != "LOCAL_FILE_TASK_COMPLETE" || text.SourceID == previousReply {
				return false
			}
			previousReply = text.SourceID
			return true
		})
	}
	if starts.Load() != 1 {
		t.Fatalf("terminal started %d times", starts.Load())
	}
	view, err := a.GetReviewFeedbackView(review.ID)
	if err != nil || len(view.FileTasks) != 1 || view.FileTasks[0].Stage != "accepted" || len(view.Feedback) != 0 {
		t.Fatal("project feedback did not use the single file-task route", view, err)
	}
	if requests.Load() < 2 {
		t.Fatal("missing loopback model requests")
	}
	// The review still launches the native TUI. Publishing the report is an
	// application-level artifact contract, not an AG lifecycle hook.
	reviewer, err := a.StartReviewSession(ReviewRequest{ParentID: key, ParentName: "A", Dir: project,
		Provider: "antigravity", Requirement: "Give a short local review result."})
	if err != nil {
		t.Fatal(err)
	}
	wait("initial native review identity", func() bool {
		rows, _ := p.Status(context.Background())
		for _, row := range rows {
			if row.RuntimeToken == reviewer.RuntimeToken && row.IdentityConfirmed && row.State == "idle" && row.Cwd == project {
				return true
			}
		}
		return false
	})
	if starts.Load() != 2 {
		t.Fatal("initial review did not use one independent native terminal", starts.Load())
	}
	if _, err := os.Stat(filepath.Join(profile, ".gemini", "config", "plugins", "theone-review-completion")); !os.IsNotExist(err) {
		t.Fatal("review launch installed a completion hook", err)
	}
	// /exit closes AG itself; an ordinary launch can leave its host shell
	// running. Wait on the exact isolated native process handles, not the
	// shell's IsRunning flag, before cleaning up the temporary profile.
	entries, err := os.ReadDir(filepath.Join(root, "runtimes"))
	if err != nil {
		t.Fatal(err)
	}
	var nativeHandles []windows.Handle
	defer func() {
		for _, h := range nativeHandles {
			windows.CloseHandle(h)
		}
	}()
	for _, entry := range entries {
		data, e := os.ReadFile(filepath.Join(root, "runtimes", entry.Name(), "snapshot.json"))
		var snapshot struct {
			PID uint32 `json:"native_pid"`
		}
		if e != nil || json.Unmarshal(data, &snapshot) != nil || snapshot.PID == 0 {
			t.Fatal("isolated native process proof unavailable", e)
		}
		h, e := windows.OpenProcess(windows.SYNCHRONIZE, false, snapshot.PID)
		if e != nil {
			t.Fatal(e)
		}
		nativeHandles = append(nativeHandles, h)
	}
	if len(nativeHandles) != 2 {
		t.Fatal("unexpected isolated native process count", len(nativeHandles))
	}
	for _, target := range []string{reviewer.RuntimeToken, token} {
		a.terms.Write(target, []byte("/exit\r"))
	}
	for _, h := range nativeHandles {
		if state, e := windows.WaitForSingleObject(h, 15000); e != nil || state != windows.WAIT_OBJECT_0 {
			t.Fatal("isolated AG did not exit gracefully", state, e)
		}
	}
	a.terms.CloseAll()
	t.Log("two file tasks and independent native review identity; no observer plugin; loopback model only")
}
