package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/antigravity"
	claudeprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/claude"
	codexprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/codex"
	"github.com/gp-alex-chen/claude-session-manager/internal/session"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
	"golang.org/x/sys/windows"
)

func TestReviewLaunchPersistsSnapshotAndRestoresWithoutResending(t *testing.T) {
	a, store, _, root := testApp(t)
	a.lookPath = func(string) (string, error) { return `C:\fixture\claude.exe`, nil }
	var launch provider.ReviewLaunch
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(command, dir string, _, _ int, env []string) (terminal.Pty, error) {
		argv, err := windows.DecomposeCommandLine(command)
		if err != nil || len(argv) == 0 || argv[0] != `C:\fixture\claude.exe` {
			t.Fatalf("review must start native CLI directly: %q %v", command, err)
		}
		launch = provider.ReviewLaunch{Executable: argv[0], Args: argv[1:]}
		return newShutdownPty(), nil
	})
	req := ReviewRequest{ParentID: "12345678-abcd-ef01-2345-6789abcdef01", ParentName: "原会话", Dir: root, Provider: "claude", Model: "opus", Effort: "high", Requirement: "检查文档\n& %PATH% $(echo never)"}
	rec, err := a.StartReviewSession(req)
	if err != nil {
		t.Fatal(err)
	}
	if rec.ChildID == "" || rec.RuntimeToken != rec.ChildID {
		t.Fatal(rec)
	}
	if len(a.GetOpenSessions()) != 0 {
		t.Fatal("preallocated ID persisted before native history")
	}
	p, _ := a.providers.Lookup(provider.Claude)
	p.(*claudeprovider.Adapter).History = func() ([]*session.Session, error) { return []*session.Session{{ID: rec.ChildID, Dir: root}}, nil }
	if launch.Executable != `C:\fixture\claude.exe` || !strings.Contains(launch.Args[len(launch.Args)-1], req.Requirement) {
		t.Fatal(launch)
	}
	expectedReport := filepath.Join(root, ".theone", "reviews", rec.ID, "report.md")
	if !strings.Contains(launch.Args[len(launch.Args)-1], expectedReport) {
		t.Fatal("review report must be in the project work directory", launch.Args[len(launch.Args)-1])
	}
	if prompt := launch.Args[len(launch.Args)-1]; !strings.Contains(prompt, filepath.Join(filepath.Dir(expectedReport), "report.ready.json")) || !strings.Contains(prompt, `{"reviewId":"`+rec.ID+`"}`) || strings.Contains(strings.ToLower(prompt), "sha256") || strings.Contains(strings.ToLower(prompt), "sha-256") || strings.Contains(prompt, "文件摘要") {
		t.Fatal("review launch does not define the minimal provider-neutral publication contract", prompt)
	}
	if err := a.store.PutReviewRule(state.ReviewRule{ID: "one", Name: "规则", Text: "不同内容"}); err != nil {
		t.Fatal(err)
	}
	a.Shutdown(context.Background())
	if ids := a.GetOpenSessions(); len(ids) != 1 || ids[0] != rec.ChildID {
		t.Fatal("saved review not restored", ids)
	}
	restored := NewAppWithStore(store)
	doc, err := restored.LoadReviewState()
	if err != nil || len(doc.Sessions) != 1 || doc.Sessions[0].Requirement != req.Requirement {
		t.Fatal(doc, err)
	}
	if doc.Sessions[0].ReportPath != expectedReport {
		t.Fatal("project report path lost on restart", doc.Sessions[0])
	}
	var command string
	restored.lookPath = a.lookPath
	restored.launch.startPTYFn = func(_, cmd, _ string) error { command = cmd; return nil }
	if _, err = restored.StartSession(rec.ChildID, root); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(command, req.Requirement) || !strings.Contains(command, "-r "+rec.ChildID) {
		t.Fatal(command)
	}
}

func TestReviewAntigravityIdentitySurvivesCloseBeforeAnyFrontendPoll(t *testing.T) {
	a, store, _, root := testApp(t)
	bin := filepath.Join(root, "agy.exe")
	if err := os.WriteFile(bin, []byte("fixture never executed"), 0600); err != nil {
		t.Fatal(err)
	}
	nativeID := "01900000-0000-7000-8000-000000000001"
	p := antigravity.New(antigravity.Config{Lookup: func(string) (string, error) { return bin, nil }, HelperExecutable: bin, TempRoot: root, EventSink: a.acceptProviderEvent, History: appAntigravityHistory{sessions: []provider.Session{{Ref: provider.SessionRef{Provider: provider.Antigravity, ID: nativeID}, Dir: root}}}})
	if err := a.providers.Register(p); err != nil {
		t.Fatal(err)
	}
	var snapshot string
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(_ string, _ string, _, _ int, env []string) (terminal.Pty, error) {
		for _, entry := range env {
			if file, ok := strings.CutPrefix(entry, "THEONE_AGY_SNAPSHOT="); ok {
				snapshot = file
			}
		}
		return newShutdownPty(), nil
	})
	rec, err := a.StartReviewSession(ReviewRequest{ParentID: "12345678-abcd-ef01-2345-6789abcdef01", Dir: root, Provider: "antigravity", Requirement: "检查文档"})
	if err != nil {
		t.Fatal(err)
	}
	if err = antigravity.WriteSnapshot(strings.NewReader(`{"conversation_id":"`+nativeID+`","agent_state":"idle"}`), snapshot); err != nil {
		t.Fatal(err)
	}
	a.TermKill(rec.RuntimeToken)
	a.Shutdown(context.Background())
	restored := NewAppWithStore(store)
	doc, err := restored.LoadReviewState()
	if err != nil || len(doc.Sessions) != 1 || doc.Sessions[0].ChildID != "antigravity:"+nativeID {
		t.Fatal("review identity lost on close", doc, err)
	}
	if len(restored.GetOpenSessions()) != 0 {
		t.Fatal("explicitly closed review was reopened")
	}
}

func TestReviewCodexKeepsFirstChildAcrossNewThreadShutdownAndRestart(t *testing.T) {
	a, store, _, root := testApp(t)
	first := "01900000-0000-7000-8000-000000000001"
	second := "01900000-0000-7000-8000-000000000002"
	var native func(string)
	live := codexprovider.NewLive(codexprovider.New(codexHistoryFunc(func(context.Context) ([]provider.Session, error) {
		return []provider.Session{{Ref: provider.SessionRef{Provider: provider.Codex, ID: first}, Dir: root}, {Ref: provider.SessionRef{Provider: provider.Codex, ID: second}, Dir: root}}, nil
	})), func(_ context.Context, _ string, client, server func([]byte), _ func()) (provider.LaunchSpec, error) {
		native = func(id string) {
			client([]byte(`{"id":1,"method":"thread/start","params":{}}`))
			server([]byte(`{"id":1,"result":{"thread":{"id":"` + id + `","status":{"type":"idle"}}}}`))
		}
		return provider.LaunchSpec{Command: "codex", Close: func() {}}, nil
	}, a.signalProviderUpdate)
	a.providers = provider.NewRegistry()
	_ = a.providers.Register(live)
	a.lookPath = func(string) (string, error) { return "codex.exe", nil }
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	rec, err := a.StartReviewSession(ReviewRequest{ParentID: "12345678-abcd-ef01-2345-6789abcdef01", Dir: root, Provider: "codex", Requirement: "检查"})
	if err != nil {
		t.Fatal(err)
	}
	native(first)
	a.reconcileRestorableIdentities(context.Background(), false)
	_ = a.GetAgents()
	native(second)
	a.reconcileRestorableIdentities(context.Background(), false)
	_ = a.GetAgents()
	a.Shutdown(context.Background())
	restored := NewAppWithStore(store)
	doc, err := restored.LoadReviewState()
	if err != nil || doc.Sessions[0].ChildID != "codex:"+first {
		t.Fatal(doc, err)
	}
	open := restored.GetOpenSessions()
	if len(open) != 1 || open[0] != "codex:"+second {
		t.Fatal("current native thread not restored", open, rec)
	}
}

func TestReviewFailedLaunchRollsBackAndInvalidRequirementsNeverStart(t *testing.T) {
	a, store, _, root := testApp(t)
	a.lookPath = func(string) (string, error) { return "claude.exe", nil }
	calls := 0
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) {
		calls++
		return nil, errors.New("start failure")
	})
	req := ReviewRequest{ParentID: "12345678-abcd-ef01-2345-6789abcdef01", Dir: root, Provider: "claude", Requirement: "检查"}
	if _, err := a.StartReviewSession(req); err == nil {
		t.Fatal("expected launch failure")
	}
	doc, err := store.Reviews()
	if err != nil || len(doc.Sessions) != 0 {
		t.Fatal(doc, err)
	}
	req.Requirement = " "
	if _, err := a.StartReviewSession(req); err == nil || calls != 1 {
		t.Fatal("invalid input launched", calls, err)
	}
	if len(doc.Defaults) != 0 {
		t.Fatalf("failed launch must not persist default: %+v", doc.Defaults)
	}
}

func TestStartReviewSessionRecordsDefaultPerSourceProviderAndPreservesOnFailure(t *testing.T) {
	a, store, _, root := testApp(t)
	_ = a.providers.Register(codexprovider.New(nil))
	a.lookPath = func(cmd string) (string, error) { return `C:\fixture\` + cmd + `.exe`, nil }
	failLaunch := false
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) {
		if failLaunch {
			return nil, errors.New("pty failure")
		}
		return newShutdownPty(), nil
	})

	// Antigravity parent -> Codex reviewer
	if _, err := a.StartReviewSession(ReviewRequest{
		ParentID:    "antigravity:12345678-abcd-ef01-2345-6789abcdef01",
		Dir:         root,
		Provider:    "codex",
		Model:       "gpt-5.4",
		Effort:      "high",
		Requirement: "审核 AG 改动",
	}); err != nil {
		t.Fatal(err)
	}
	// Codex parent -> Claude reviewer
	if _, err := a.StartReviewSession(ReviewRequest{
		ParentID:    "codex:01900000-0000-7000-8000-000000000001",
		Dir:         root,
		Provider:    "claude",
		Model:       "opus",
		Effort:      "max",
		Requirement: "审核 Codex 改动",
	}); err != nil {
		t.Fatal(err)
	}
	// Failed launch for Antigravity parent must not overwrite its saved default.
	failLaunch = true
	if _, err := a.StartReviewSession(ReviewRequest{
		ParentID:    "antigravity:12345678-abcd-ef01-2345-6789abcdef01",
		Dir:         root,
		Provider:    "claude",
		Model:       "sonnet",
		Effort:      "low",
		Requirement: "失败不覆盖",
	}); err == nil {
		t.Fatal("expected launch failure")
	}

	restarted := NewAppWithStore(store)
	doc, err := restarted.LoadReviewState()
	if err != nil {
		t.Fatal(err)
	}
	wantAG := state.ReviewDefault{Provider: "codex", Model: "gpt-5.4", Effort: "high"}
	wantCodex := state.ReviewDefault{Provider: "claude", Model: "opus", Effort: "max"}
	if doc.Defaults["antigravity"] != wantAG || doc.Defaults["codex"] != wantCodex || len(doc.Defaults) != 2 {
		t.Fatalf("persisted defaults = %+v", doc.Defaults)
	}
}
