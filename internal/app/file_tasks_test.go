package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/antigravity"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

type fileTaskProvider struct {
	kind                          provider.ID
	token, dir, id, text, receipt string
	sent                          int
	unknown                       bool
	state                         string
	beforeDispatch                func()
}

func (p *fileTaskProvider) PrepareLaunch(context.Context, provider.OpenRequest) (provider.LaunchSpec, error) {
	return provider.LaunchSpec{}, errors.New("file tasks must never start a terminal")
}

func (p *fileTaskProvider) Descriptor() provider.Descriptor { return provider.Descriptor{ID: p.kind} }
func (p *fileTaskProvider) ValidateSessionID(string) error  { return nil }
func (p *fileTaskProvider) Status(context.Context) ([]agent.AgentInfo, error) {
	return []agent.AgentInfo{{SessionID: p.id, RuntimeToken: p.token, Cwd: p.dir, State: p.state}}, nil
}
func (p *fileTaskProvider) SendReviewMessage(_ context.Context, id, dir, text string, before func() error) (provider.ReviewMessageReceipt, error) {
	if p.beforeDispatch != nil {
		p.beforeDispatch()
	}
	if p.state != "idle" {
		return provider.ReviewMessageReceipt{}, provider.ErrReviewTargetBusy
	}
	if err := before(); err != nil {
		return provider.ReviewMessageReceipt{}, err
	}
	p.sent++
	p.text = text
	if p.unknown {
		return provider.ReviewMessageReceipt{}, errors.New("lost receipt")
	}
	return provider.ReviewMessageReceipt{TurnID: "turn"}, nil
}
func (p *fileTaskProvider) PrepareFileTerminal(token, id string) (*antigravity.FileTerminalTarget, error) {
	if p.state != "idle" {
		return nil, provider.ErrReviewTargetBusy
	}
	return &antigravity.FileTerminalTarget{Token: token, ID: id, Dir: p.dir}, nil
}
func (p *fileTaskProvider) GuardFileTerminal(*antigravity.FileTerminalTarget, int) (func() error, func(), error) {
	return func() error {
		if p.beforeDispatch != nil {
			p.beforeDispatch()
		}
		if p.state != "idle" {
			return provider.ErrReviewTargetBusy
		}
		return nil
	}, func() {}, nil
}
func (p *fileTaskProvider) FileInstructionReceipt(string, string) string { return p.receipt }

func fileTaskApp(t *testing.T, kind provider.ID) (*App, *fileTaskProvider, string) {
	t.Helper()
	root := t.TempDir()
	p := &fileTaskProvider{kind: kind, token: "fixture-runtime", dir: root, id: "01900000-0000-7000-8000-000000000001", state: "idle"}
	a := NewAppWithStore(state.NewStore(root))
	a.lifecycle.ctx = context.Background()
	a.providers = provider.NewRegistry()
	if err := a.providers.Register(p); err != nil {
		t.Fatal(err)
	}
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, a.store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	if err := a.terms.Start(p.token, "fixture", root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.terms.CloseAll)
	path := filepath.Join(root, "中文 交付 & 复核.md")
	if err := os.WriteFile(path, []byte("PRIVATE_FULL_BODY_MUST_STAY_IN_FILE"), 0600); err != nil {
		t.Fatal(err)
	}
	return a, p, path
}

func TestFileInstructionExistingCodexRepeatsWithoutNewSession(t *testing.T) {
	a, p, path := fileTaskApp(t, provider.Codex)
	key := "codex:" + p.id
	for i := 0; i < 2; i++ {
		item, err := a.PrepareFileInstruction(FileInstructionRequest{Target: key, Path: path, Instruction: "请整体复核。"})
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(item.Text, "PRIVATE_FULL_BODY") || !strings.Contains(item.Text, path) {
			t.Fatal(item.Text)
		}
		result, err := a.SendFileInstruction(item.ID, false)
		if err != nil || result.Stage != "accepted" {
			t.Fatal(result, err)
		}
		_, err = a.SendFileInstruction(item.ID, false)
		if err != nil || p.sent != i+1 {
			t.Fatal("duplicate dispatch", p.sent, err)
		}
	}
	if len(a.terms.RuntimeTokens()) != 1 {
		t.Fatal("must keep the same terminal")
	}
}

func TestFileInstructionChangedFileClosedTargetAndLostReceipt(t *testing.T) {
	a, p, path := fileTaskApp(t, provider.Codex)
	key := "codex:" + p.id
	item, err := a.PrepareFileInstruction(FileInstructionRequest{Target: key, Path: path, Instruction: "check"})
	if err != nil {
		t.Fatal(err)
	}
	os.WriteFile(path, []byte("changed"), 0600)
	result, err := a.SendFileInstruction(item.ID, false)
	if err != nil || result.Stage != "canceled" || p.sent != 0 {
		t.Fatal(result, err)
	}
	p.unknown = true
	item, err = a.PrepareFileInstruction(FileInstructionRequest{Target: key, Path: path, Instruction: "check"})
	if err != nil {
		t.Fatal(err)
	}
	result, err = a.SendFileInstruction(item.ID, false)
	if err != nil || result.Stage != "unknown" || p.sent != 1 {
		t.Fatal(result, err)
	}
	restored := NewAppWithStore(state.NewStore(filepath.Dir(path)))
	restored.providers = a.providers
	history, err := restored.ListFileInstructions(key)
	if err != nil || len(history) != 2 || history[1].Stage != "unknown" || p.sent != 1 {
		t.Fatal(history, err)
	}
	a.terms.Kill(p.token)
	if _, err = a.PrepareFileInstruction(FileInstructionRequest{Target: key, Path: path, Instruction: "check"}); err == nil {
		t.Fatal("closed target must not start")
	}
}

func TestAGFileInstructionNeedsCurrentReadyConfirmationAndNativeReceipt(t *testing.T) {
	a, p, path := fileTaskApp(t, provider.Antigravity)
	key := "antigravity:" + p.id
	req := FileInstructionRequest{Target: key, Path: path, Instruction: "check"}
	item, err := a.PrepareFileInstruction(req)
	if err != nil {
		t.Fatal(err)
	}
	result, err := a.SendFileInstruction(item.ID, false)
	if err != nil || result.Stage != "canceled" {
		t.Fatal(result, err)
	}
	item, err = a.PrepareFileInstruction(req)
	if err != nil {
		t.Fatal(err)
	}
	a.terms.Write(p.token, []byte("manual input"))
	result, err = a.SendFileInstruction(item.ID, true)
	if err != nil || result.Stage != "canceled" {
		t.Fatal(result, err)
	}
	item, err = a.PrepareFileInstruction(req)
	if err != nil {
		t.Fatal(err)
	}
	result, err = a.SendFileInstruction(item.ID, true)
	if err != nil || result.Stage != "submitted" {
		t.Fatal(result, err)
	}
	p.receipt = "step:2"
	history, err := a.ListFileInstructions(key)
	if err != nil || history[2].Stage != "accepted" || history[2].Receipt != "native-transcript" {
		t.Fatal(history, err)
	}
}

func TestInstructionFileRejectsBinaryAndControlText(t *testing.T) {
	a, p, path := fileTaskApp(t, provider.Codex)
	for _, text := range []string{"", "read\nnext", "read\x1b[201~"} {
		if _, err := a.PrepareFileInstruction(FileInstructionRequest{Target: "codex:" + p.id, Path: path, Instruction: text}); err == nil {
			t.Fatal("invalid instruction accepted")
		}
	}
	os.WriteFile(path, []byte{0xff, 0x00}, 0600)
	if _, err := readInstructionFile(path); err == nil {
		t.Fatal("binary accepted")
	}
}

func TestFileInstructionRechecksPreparedInstanceAtNativeWrite(t *testing.T) {
	a, p, path := fileTaskApp(t, provider.Codex)
	item, err := a.PrepareFileInstruction(FileInstructionRequest{Target: "codex:" + p.id, Path: path, Instruction: "check"})
	if err != nil {
		t.Fatal(err)
	}
	p.beforeDispatch = func() {
		a.terms.Kill(p.token)
		if err := a.terms.Start(p.token, "fixture", p.dir); err != nil {
			t.Fatal(err)
		}
	}
	result, err := a.SendFileInstruction(item.ID, false)
	if err != nil || result.Stage != "canceled" || p.sent != 0 {
		t.Fatal("prepared confirmation reached replacement instance", result, err)
	}
}

func TestFileDeliveryEventsFollowPreparedSubmittedAndTranscriptReceipt(t *testing.T) {
	a, p, path := fileTaskApp(t, provider.Antigravity)
	key := "antigravity:" + p.id
	want := deliveryChange{Kind: "file_instruction", TargetID: key}
	item, err := a.PrepareFileInstruction(FileInstructionRequest{Target: key, Path: path, Instruction: "fixture"})
	if err != nil {
		t.Fatal(err)
	}
	expectDeliveryInvalidation(t, a, want)
	result, err := a.SendFileInstruction(item.ID, true)
	if err != nil || result.Stage != "submitted" {
		t.Fatal(result, err)
	}
	expectDeliveryInvalidation(t, a, want)
	p.receipt = "fixture-receipt"
	items, err := a.ListFileInstructions(key)
	if err != nil || len(items) != 1 || items[0].Stage != "accepted" {
		t.Fatal(items, err)
	}
	expectDeliveryInvalidation(t, a, want)
	if _, err := a.ListFileInstructions(key); err != nil || len(a.currentEvents().take().delivery) != 0 {
		t.Fatal("terminal receipt replayed invalidation", err)
	}
}

func TestFileDeliveryObserverAndRecoveryTrackExternalJournalChanges(t *testing.T) {
	a, p, path := fileTaskApp(t, provider.Codex)
	key := "codex:" + p.id
	external := state.NewStore(p.dir)
	item := state.FileTask{ID: "external-fixture", Target: key, Path: path, Dir: p.dir, Hash: "fixture", Text: "fixture", Stage: "prepared"}
	if err := external.PutFileTask(item); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	changes, err := a.store.WatchFileTaskChanges(ctx)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	defer closeDeliveryWatch(t, cancel, changes)
	observe := a.fileDeliveryObserver(a.currentEvents())
	read := func() {
		items, err := a.store.FileTaskSnapshot()
		if err != nil {
			t.Fatal(err)
		}
		observe(items)
	}
	want := deliveryChange{Kind: "file_instruction", TargetID: key}
	read()
	expectDeliveryInvalidation(t, a, want)
	if changed, err := external.TransitionFileTask(item.ID, "prepared", "dispatching", "fixture", "", ""); err != nil || !changed {
		t.Fatal(changed, err)
	}
	awaitReviewEvent(t, changes)
	read()
	expectDeliveryInvalidation(t, a, want)
	read()
	if len(a.currentEvents().take().delivery) != 0 {
		t.Fatal("unchanged file journal replayed events")
	}
	items, err := a.ListFileInstructions(key)
	if err != nil || len(items) != 1 || items[0].Stage != "unknown" {
		t.Fatal("recovery did not mark incomplete delivery unknown", items, err)
	}
	expectDeliveryInvalidation(t, a, want)
}

func TestManualReviewFeedbackFileSendEmitsReturnFlowEvent(t *testing.T) {
	a, p, _ := fileTaskApp(t, provider.Antigravity)
	parentKey := "antigravity:" + p.id
	childKey := "codex:01900000-0000-7000-8000-000000000088"
	reportPath := filepath.Join(p.dir, ".theone", "reviews", "manual-review", "report.md")
	if err := os.MkdirAll(filepath.Dir(reportPath), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(reportPath, []byte("# 审核报告\n全部通过。\n"), 0600); err != nil {
		t.Fatal(err)
	}
	rec := state.ReviewSession{
		ID: "manual-review", ParentID: parentKey, ParentName: "Main",
		RuntimeToken: "new-codex-review-manual", ChildID: childKey,
		Dir: p.dir, Provider: "codex", Requirement: "check", ReportPath: reportPath,
	}
	if err := a.store.PutReviewSession(rec); err != nil {
		t.Fatal(err)
	}
	report, err := a.CaptureReviewReport(rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	fbFile, err := a.SaveReviewFeedbackFile(ReviewFeedbackRequest{ReviewID: rec.ID, ReportID: report.ID, Body: "补充意见"})
	if err != nil {
		t.Fatal(err)
	}
	_ = a.currentEvents().take()
	prepared, err := a.PrepareFileInstruction(FileInstructionRequest{
		Target: parentKey, Path: fbFile.Path, ExpectedHash: fbFile.Hash, Instruction: "请核对审核意见",
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = a.currentEvents().take()
	sent, err := a.SendFileInstruction(prepared.ID, true)
	if err != nil || sent.Stage != "submitted" {
		t.Fatalf("send manual feedback failed: sent=%+v err=%v", sent, err)
	}
	events := publicationEvents(a.currentEvents())
	if len(events) != 1 || events[0].ReviewID != rec.ID || events[0].ReportID != "feedback:"+sent.ID {
		t.Fatalf("manual feedback send did not emit return flow: %+v", events)
	}
}
