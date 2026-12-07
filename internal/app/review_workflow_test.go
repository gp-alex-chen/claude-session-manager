package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

const workflowParent = "codex:01900000-0000-7000-8000-000000000001"

type workflowProvider struct {
	ready     bool
	sent      int
	starts    int
	unknown   bool
	startErr  error
	verifyErr error
	afterSend func()
}

func (p *workflowProvider) VerifyReviewResume(_ context.Context, id, dir string) error {
	return p.verifyErr
}

func (*workflowProvider) Descriptor() provider.Descriptor {
	return provider.Descriptor{ID: provider.Codex, Name: "fixture"}
}
func (*workflowProvider) ValidateSessionID(string) error { return nil }
func (p *workflowProvider) PrepareLaunch(_ context.Context, req provider.OpenRequest) (provider.LaunchSpec, error) {
	p.starts++
	if req.Ref == nil || req.Ref.ID != "01900000-0000-7000-8000-000000000001" {
		return provider.LaunchSpec{}, errors.New("wrong resume target")
	}
	return provider.LaunchSpec{Command: "fixture", Identity: req.Ref}, p.startErr
}
func (p *workflowProvider) SendReviewMessage(_ context.Context, id, dir, text string, before func() error) (provider.ReviewMessageReceipt, error) {
	if !p.ready {
		return provider.ReviewMessageReceipt{}, errors.New("busy or not ready")
	}
	if !strings.Contains(text, "TheOne 审核反馈") || id != "01900000-0000-7000-8000-000000000001" {
		return provider.ReviewMessageReceipt{}, errors.New("wrong message")
	}
	if err := before(); err != nil {
		return provider.ReviewMessageReceipt{}, err
	}
	p.sent++
	if p.afterSend != nil {
		p.afterSend()
	}
	if p.unknown {
		return provider.ReviewMessageReceipt{}, errors.New("lost acknowledgement")
	}
	return provider.ReviewMessageReceipt{TurnID: "receipt"}, nil
}

func newWorkflowApp(t *testing.T, store *state.Store, p *workflowProvider) *App {
	t.Helper()
	a := NewAppWithStore(store)
	a.debugLog = func(string) {}
	a.lookPath = func(string) (string, error) { return "fixture.exe", nil }
	a.providers = provider.NewRegistry()
	if err := a.providers.Register(p); err != nil {
		t.Fatal(err)
	}
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	a.ctx = context.Background()
	t.Cleanup(func() { a.terms.CloseAll() })
	return a
}

func seedWorkflow(t *testing.T, a *App) state.ReviewFeedback {
	t.Helper()
	dir := t.TempDir()
	if err := a.store.PutReviewSession(state.ReviewSession{ID: "review", ParentID: workflowParent, ParentName: "A", RuntimeToken: "child", Dir: dir, Provider: "antigravity", Requirement: "check"}); err != nil {
		t.Fatal(err)
	}
	path, err := a.store.WriteReviewMaterial("review", "report", "# Audit\nSpecific issue and evidence.\n")
	if err != nil {
		t.Fatal(err)
	}
	report, err := a.CaptureReviewReport("review")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte("A later report that must not replace the approved version"), 0600); err != nil {
		t.Fatal(err)
	}
	feedback, err := a.QueueReviewFeedback(ReviewFeedbackRequest{ReviewID: "review", ReportID: report.ID, Body: report.Body, Instruction: "verify and fix"})
	if err != nil {
		t.Fatal(err)
	}
	return feedback
}

func TestReviewFeedbackBusyToIdleRestoresExactParentAndSendsOnce(t *testing.T) {
	p := &workflowProvider{}
	store := state.NewStore(t.TempDir())
	a := newWorkflowApp(t, store, p)
	item := seedWorkflow(t, a)
	a.processReviewFeedback(a.ctx)
	if p.starts != 1 || p.sent != 0 {
		t.Fatalf("start=%d sent=%d", p.starts, p.sent)
	}
	doc, _ := store.Reviews()
	if doc.Feedback[0].Stage != "queued" {
		t.Fatal(doc.Feedback)
	}
	p.ready = true
	a.processReviewFeedback(a.ctx)
	a.processReviewFeedback(a.ctx)
	doc, _ = store.Reviews()
	if p.sent != 1 || doc.Feedback[0].Stage != "accepted" || doc.Feedback[0].TurnID != "receipt" {
		t.Fatalf("sent=%d feedback=%+v", p.sent, doc.Feedback)
	}
	path, _ := store.ReviewMaterialPath(item.ID, "feedback")
	body, _ := os.ReadFile(path)
	if !strings.Contains(string(body), "Specific issue") || strings.Contains(string(body), "later report") {
		t.Fatalf("unstable payload: %s", body)
	}
	view, err := a.GetReviewFeedbackView("review")
	if err != nil || !view.CanAutoSend {
		t.Fatal(view, err)
	}
}

func TestReviewFeedbackUnknownNeverReplaysAfterShutdownPersistStartupRestore(t *testing.T) {
	p := &workflowProvider{ready: true, unknown: true}
	store := state.NewStore(t.TempDir())
	a := newWorkflowApp(t, store, p)
	seedWorkflow(t, a)
	a.processReviewFeedback(a.ctx)
	a.shutdown(context.Background())
	next := &workflowProvider{ready: true}
	restarted := newWorkflowApp(t, store, next)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	restarted.startup(ctx)
	defer restarted.shutdown(context.Background())
	doc, err := store.Reviews()
	if err != nil || doc.Feedback[0].Stage != "unknown" {
		t.Fatal(doc.Feedback, err)
	}
	restarted.lifecycleMu.Lock()
	restarted.ctx = context.Background()
	restarted.lifecycleMu.Unlock()
	restarted.processReviewFeedback(restarted.ctx)
	if p.sent != 1 || next.sent != 0 {
		t.Fatalf("replayed: first=%d next=%d", p.sent, next.sent)
	}
}

func TestReviewFeedbackReceiptSaveFailureLeavesDurableAttemptAndDoesNotResend(t *testing.T) {
	root := t.TempDir()
	store := state.NewStore(root)
	p := &workflowProvider{ready: true}
	a := newWorkflowApp(t, store, p)
	seedWorkflow(t, a)
	path := filepath.Join(root, "reviews.json")
	backup := filepath.Join(root, "saved-review-journal.json")
	p.afterSend = func() {
		if err := os.Rename(path, backup); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	a.processReviewFeedback(a.ctx)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(backup, path); err != nil {
		t.Fatal(err)
	}
	doc, _ := store.Reviews()
	if doc.Feedback[0].Stage != "dispatching" {
		t.Fatal(doc.Feedback)
	}
	a.recoverReviewFeedback()
	a.processReviewFeedback(a.ctx)
	doc, _ = store.Reviews()
	if p.sent != 1 || doc.Feedback[0].Stage != "unknown" {
		t.Fatalf("sent=%d feedback=%+v", p.sent, doc.Feedback)
	}
}

func TestReviewFeedbackRestoreFailureAndCanceledQueueNeverSend(t *testing.T) {
	p := &workflowProvider{ready: true, startErr: errors.New("missing native history")}
	store := state.NewStore(t.TempDir())
	a := newWorkflowApp(t, store, p)
	item := seedWorkflow(t, a)
	a.processReviewFeedback(a.ctx)
	if p.sent != 0 {
		t.Fatal("sent without restored identity")
	}
	if err := a.CancelReviewFeedback(item.ID); err != nil {
		t.Fatal(err)
	}
	p.startErr = nil
	a.processReviewFeedback(a.ctx)
	if p.sent != 0 || p.starts != 1 {
		t.Fatalf("start=%d sent=%d", p.starts, p.sent)
	}
}

func TestReviewFeedbackMissingNativeParentNeverStartsAReplacement(t *testing.T) {
	p := &workflowProvider{ready: true, verifyErr: errors.New("native target missing")}
	store := state.NewStore(t.TempDir())
	a := newWorkflowApp(t, store, p)
	seedWorkflow(t, a)
	a.processReviewFeedback(a.ctx)
	a.processReviewFeedback(a.ctx)
	if p.starts != 0 || p.sent != 0 {
		t.Fatalf("replacement started: starts=%d sent=%d", p.starts, p.sent)
	}
	doc, _ := store.Reviews()
	if doc.Feedback[0].Stage != "queued" {
		t.Fatal(doc.Feedback)
	}
}

func TestQueuedReviewFeedbackSurvivesShutdownAndRestoredParentAcceptsOnce(t *testing.T) {
	p := &workflowProvider{}
	store := state.NewStore(t.TempDir())
	a := newWorkflowApp(t, store, p)
	seedWorkflow(t, a)
	a.processReviewFeedback(a.ctx)
	a.shutdown(context.Background())
	next := &workflowProvider{ready: true}
	restarted := newWorkflowApp(t, store, next)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	restarted.startup(ctx)
	defer restarted.shutdown(context.Background())
	doc, err := store.Reviews()
	if err != nil || doc.Feedback[0].Stage != "queued" {
		t.Fatal(doc.Feedback, err)
	}
	restarted.lifecycleMu.Lock()
	restarted.ctx = context.Background()
	restarted.lifecycleMu.Unlock()
	if _, err := restarted.StartSession(workflowParent, doc.Sessions[0].Dir); err != nil {
		t.Fatal(err)
	}
	restarted.processReviewFeedback(restarted.ctx)
	restarted.processReviewFeedback(restarted.ctx)
	if p.sent != 0 || next.sent != 1 {
		t.Fatalf("queued recovery sent=%d/%d", p.sent, next.sent)
	}
}
