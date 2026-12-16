package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
	"github.com/wailsapp/wails/v2/pkg/runtime"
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
	a.lifecycle.ctx = context.Background()
	t.Cleanup(func() { a.terms.CloseAll() })
	return a
}

func seedWorkflowReport(t *testing.T, a *App) state.ReviewReport {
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
	return report
}

func seedWorkflow(t *testing.T, a *App) state.ReviewFeedback {
	t.Helper()
	report := seedWorkflowReport(t, a)
	feedback, err := a.QueueReviewFeedback(ReviewFeedbackRequest{ReviewID: "review", ReportID: report.ID, Body: report.Body, Instruction: "verify and fix"})
	if err != nil {
		t.Fatal(err)
	}
	return feedback
}

func awaitReviewEvent[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case event := <-ch:
		return event
	case <-time.After(5 * time.Second):
		t.Fatal("review worker did not make progress")
		var zero T
		return zero
	}
}

func TestReviewFeedbackLoopSleepsAndRetainsExternalChangesDuringRetry(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	wake, changes := make(chan struct{}, 1), make(chan struct{}, 1)
	scans, scanResults := make(chan struct{}), make(chan bool)
	armed, ticks := make(chan struct{}, 4), make(chan time.Time)
	done := make(chan struct{})
	go func() {
		defer close(done)
		runReviewFeedbackLoop(ctx, wake, func() <-chan struct{} { return changes }, func() bool {
			select {
			case scans <- struct{}{}:
			case <-ctx.Done():
				return false
			}
			select {
			case active := <-scanResults:
				return active
			case <-ctx.Done():
				return false
			}
		}, func() (<-chan time.Time, func()) {
			armed <- struct{}{}
			return ticks, func() {}
		})
	}()
	awaitReviewEvent(t, scans)
	scanResults <- false // initially idle
	wake <- struct{}{}
	awaitReviewEvent(t, scans) // local durable queue wake
	select {
	case <-armed:
		t.Fatal("idle worker armed a periodic disk scan")
	default:
	}
	scanResults <- true // queued, wait for retry
	awaitReviewEvent(t, armed)
	changes <- struct{}{}
	select {
	case ticks <- time.Now():
	case <-scans:
		t.Fatal("filesystem notification bypassed queued retry cadence")
	case <-time.After(5 * time.Second):
		t.Fatal("queued worker did not wait for retry")
	}
	awaitReviewEvent(t, scans)
	if len(changes) != 1 {
		t.Fatal("external event was discarded while retrying")
	}
	scanResults <- false       // all queued records processed
	awaitReviewEvent(t, scans) // retained external event now triggers reconciliation
	scanResults <- false
	cancel()
	awaitReviewEvent(t, done)
}

func TestReviewFeedbackLoopReRegistersFailedWatcher(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	changes, replacement := make(chan struct{}, 1), make(chan struct{}, 1)
	scans, armed := make(chan struct{}, 4), make(chan struct{}, 4)
	ticks := make(chan time.Time)
	done := make(chan struct{})
	watchCalls := 0
	go func() {
		defer close(done)
		runReviewFeedbackLoop(ctx, nil, func() <-chan struct{} {
			watchCalls++
			switch watchCalls {
			case 1:
				return nil
			case 2:
				return changes
			default:
				return replacement
			}
		}, func() bool {
			scans <- struct{}{}
			return false
		}, func() (<-chan time.Time, func()) {
			armed <- struct{}{}
			return ticks, func() {}
		})
	}()
	awaitReviewEvent(t, scans)
	awaitReviewEvent(t, armed)
	ticks <- time.Now()
	awaitReviewEvent(t, scans)
	changes <- struct{}{}
	awaitReviewEvent(t, scans)
	close(changes)
	awaitReviewEvent(t, armed)
	ticks <- time.Now()
	awaitReviewEvent(t, scans)
	replacement <- struct{}{}
	awaitReviewEvent(t, scans)
	cancel()
	awaitReviewEvent(t, done)
	if watchCalls != 3 {
		t.Fatal("watcher was not re-registered", watchCalls)
	}
	select {
	case <-armed:
		t.Fatal("recovered idle watcher kept polling")
	default:
	}
}

func TestReviewFeedbackDurableQueueWakesEvenWhenMaterialWriteFails(t *testing.T) {
	root := t.TempDir()
	p := &workflowProvider{ready: true}
	a := newWorkflowApp(t, state.NewStore(root), p)
	report := seedWorkflowReport(t, a)
	materials := filepath.Join(root, "review-materials")
	backup := filepath.Join(root, "saved-materials")
	if err := os.Rename(materials, backup); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(materials, []byte("fixture blocks material directory"), 0600); err != nil {
		t.Fatal(err)
	}
	item, err := a.QueueReviewFeedback(ReviewFeedbackRequest{ReviewID: "review", ReportID: report.ID, Body: report.Body, Instruction: "verify and fix"})
	if err == nil || item.Stage != "queued" {
		t.Fatal(item, err)
	}
	select {
	case <-a.review.feedbackWake:
	default:
		t.Fatal("durable queue did not wake worker after material error")
	}
	if err := os.Remove(materials); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(backup, materials); err != nil {
		t.Fatal(err)
	}
	if a.processReviewFeedback(a.lifecycle.ctx) {
		t.Fatal("queue should become empty")
	}
	doc, err := a.store.Reviews()
	if err != nil || p.sent != 1 || doc.Feedback[0].Stage != "accepted" {
		t.Fatal(p.sent, doc.Feedback, err)
	}
}

func TestReviewFeedbackIdleWorkerDiscoversAnotherStoreQueue(t *testing.T) {
	root := t.TempDir()
	p := &workflowProvider{ready: true}
	store := state.NewStore(root)
	a := newWorkflowApp(t, store, p)
	report := seedWorkflowReport(t, a)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a.lifecycle.ctx = ctx
	changes, err := store.WatchReviewChanges(ctx)
	if err != nil {
		t.Fatal(err)
	}
	firstScan, sent, done := make(chan struct{}, 1), make(chan struct{}, 1), make(chan struct{})
	go func() {
		defer close(done)
		runReviewFeedbackLoop(ctx, a.review.feedbackWake, func() <-chan struct{} { return changes }, func() bool {
			active := a.processReviewFeedback(ctx)
			select {
			case firstScan <- struct{}{}:
			default:
			}
			if p.sent > 0 {
				select {
				case sent <- struct{}{}:
				default:
				}
			}
			return active
		}, func() (<-chan time.Time, func()) {
			timer := time.NewTimer(time.Second)
			return timer.C, func() { timer.Stop() }
		})
	}()
	awaitReviewEvent(t, firstScan)
	if _, err := os.Stat(filepath.Join(root, ".review-dispatch.lock")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("empty queue acquired dispatch lease", err)
	}
	item, err := state.NewStore(root).QueueReviewFeedback(state.ReviewFeedback{ID: "external", ReviewID: "review", ReportID: report.ID, Body: report.Body, Instruction: "verify"})
	if err != nil || item.Stage != "queued" {
		t.Fatal(item, err)
	}
	awaitReviewEvent(t, sent)
	cancel()
	awaitReviewEvent(t, done)
	deadline := time.After(5 * time.Second)
	for changes != nil {
		select {
		case _, ok := <-changes:
			if !ok {
				changes = nil
			}
		case <-deadline:
			t.Fatal("OS watcher did not release its handles")
		}
	}
	doc, err := a.store.Reviews()
	if err != nil || p.sent != 1 || doc.Feedback[0].Stage != "accepted" {
		t.Fatal(p.sent, doc.Feedback, err)
	}
}

func TestReviewFeedbackTwoInstancesStillDispatchJustOnce(t *testing.T) {
	root := t.TempDir()
	p1, p2 := &workflowProvider{ready: true}, &workflowProvider{ready: true}
	first := newWorkflowApp(t, state.NewStore(root), p1)
	second := newWorkflowApp(t, state.NewStore(root), p2)
	seedWorkflow(t, first)
	start := make(chan struct{})
	done := make(chan bool, 2)
	for _, app := range []*App{first, second} {
		go func() {
			<-start
			done <- app.processReviewFeedback(app.lifecycle.ctx)
		}()
	}
	close(start)
	awaitReviewEvent(t, done)
	awaitReviewEvent(t, done)
	doc, err := first.store.Reviews()
	if err != nil || p1.sent+p2.sent != 1 || doc.Feedback[0].Stage != "accepted" {
		t.Fatal(p1.sent, p2.sent, doc.Feedback, err)
	}
}

func TestChooseReviewArtifactUsesInjectedFileChooser(t *testing.T) {
	a := NewAppWithStore(state.NewStore(t.TempDir()))
	path := filepath.Join(t.TempDir(), "artifact.md")
	if err := os.WriteFile(path, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	a.fileTasks.chooseFileFn = func(_ context.Context, options runtime.OpenDialogOptions) (string, error) {
		if options.Title != "选择交付文件" {
			t.Fatal(options)
		}
		return path, nil
	}
	text, err := a.ChooseReviewArtifact()
	if err != nil || !strings.Contains(text.Text, path) || strings.Contains(strings.ToLower(text.Text), "sha256") || strings.Contains(text.Text, state.ReviewTextHash("fixture")) {
		t.Fatal(text, err)
	}
}

func TestReviewFeedbackBusyToIdleRestoresExactParentAndSendsOnce(t *testing.T) {
	p := &workflowProvider{}
	store := state.NewStore(t.TempDir())
	a := newWorkflowApp(t, store, p)
	item := seedWorkflow(t, a)
	a.processReviewFeedback(a.lifecycle.ctx)
	if p.starts != 1 || p.sent != 0 {
		t.Fatalf("start=%d sent=%d", p.starts, p.sent)
	}
	doc, _ := store.Reviews()
	if doc.Feedback[0].Stage != "queued" {
		t.Fatal(doc.Feedback)
	}
	p.ready = true
	a.processReviewFeedback(a.lifecycle.ctx)
	a.processReviewFeedback(a.lifecycle.ctx)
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
	a.processReviewFeedback(a.lifecycle.ctx)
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
	restarted.lifecycle.mu.Lock()
	restarted.lifecycle.ctx = context.Background()
	restarted.lifecycle.mu.Unlock()
	restarted.processReviewFeedback(restarted.lifecycle.ctx)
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
	a.processReviewFeedback(a.lifecycle.ctx)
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
	a.processReviewFeedback(a.lifecycle.ctx)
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
	a.processReviewFeedback(a.lifecycle.ctx)
	if p.sent != 0 {
		t.Fatal("sent without restored identity")
	}
	if err := a.CancelReviewFeedback(item.ID); err != nil {
		t.Fatal(err)
	}
	p.startErr = nil
	a.processReviewFeedback(a.lifecycle.ctx)
	if p.sent != 0 || p.starts != 1 {
		t.Fatalf("start=%d sent=%d", p.starts, p.sent)
	}
}

func TestReviewFeedbackMissingNativeParentNeverStartsAReplacement(t *testing.T) {
	p := &workflowProvider{ready: true, verifyErr: errors.New("native target missing")}
	store := state.NewStore(t.TempDir())
	a := newWorkflowApp(t, store, p)
	seedWorkflow(t, a)
	a.processReviewFeedback(a.lifecycle.ctx)
	a.processReviewFeedback(a.lifecycle.ctx)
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
	a.processReviewFeedback(a.lifecycle.ctx)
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
	restarted.lifecycle.mu.Lock()
	restarted.lifecycle.ctx = context.Background()
	restarted.lifecycle.mu.Unlock()
	if _, err := restarted.StartSession(workflowParent, doc.Sessions[0].Dir); err != nil {
		t.Fatal(err)
	}
	restarted.processReviewFeedback(restarted.lifecycle.ctx)
	restarted.processReviewFeedback(restarted.lifecycle.ctx)
	if p.sent != 0 || next.sent != 1 {
		t.Fatalf("queued recovery sent=%d/%d", p.sent, next.sent)
	}
}

func expectDeliveryInvalidation(t *testing.T, a *App, want deliveryChange) {
	t.Helper()
	batch := a.currentEvents().take()
	if len(batch.delivery) != 1 || batch.delivery[0] != want {
		t.Fatalf("durable transition did not invalidate its exact delivery view, got=%+v want=%+v", batch.delivery, want)
	}
}

func TestReviewDeliveryEventsFollowPersistedCaptureQueueCancelAndDispatch(t *testing.T) {
	p := &workflowProvider{ready: true}
	a := newWorkflowApp(t, state.NewStore(t.TempDir()), p)
	want := deliveryChange{Kind: "review_feedback", ReviewID: "review"}
	report := seedWorkflowReport(t, a)
	expectDeliveryInvalidation(t, a, want)
	request := ReviewFeedbackRequest{ReviewID: "review", ReportID: report.ID, Body: report.Body, Instruction: "fixture"}
	item, err := a.QueueReviewFeedback(request)
	if err != nil {
		t.Fatal(err)
	}
	expectDeliveryInvalidation(t, a, want)
	if err = a.CancelReviewFeedback(item.ID); err != nil {
		t.Fatal(err)
	}
	expectDeliveryInvalidation(t, a, want)
	if _, err = a.QueueReviewFeedback(request); err != nil {
		t.Fatal(err)
	}
	expectDeliveryInvalidation(t, a, want)
	p.afterSend = func() {
		doc, err := a.store.Reviews()
		if err != nil || doc.Feedback[len(doc.Feedback)-1].Stage != "dispatching" {
			t.Fatal("dispatch event must follow durable state", doc.Feedback, err)
		}
		expectDeliveryInvalidation(t, a, want)
	}
	a.processReviewFeedback(a.lifecycle.ctx)
	doc, err := a.store.Reviews()
	if err != nil || doc.Feedback[len(doc.Feedback)-1].Stage != "accepted" {
		t.Fatal("final receipt not durably accepted", doc.Feedback, err)
	}
	finalItem := doc.Feedback[len(doc.Feedback)-1]
	batch := a.currentEvents().take()
	wantReturn := deliveryChange{Kind: "review_report", ReviewID: "review", ReportID: "feedback:" + finalItem.ID}
	if len(batch.delivery) != 2 || batch.delivery[0] != want || batch.delivery[1] != wantReturn {
		t.Fatalf("accepted review feedback must emit both invalidation and return flow, got=%+v want=[%+v %+v]", batch.delivery, want, wantReturn)
	}
	a.processReviewFeedback(a.lifecycle.ctx)
	if len(a.currentEvents().take().delivery) != 0 {
		t.Fatal("idle scan replayed delivery event")
	}
}

func closeDeliveryWatch(t *testing.T, cancel context.CancelFunc, changes <-chan struct{}) {
	t.Helper()
	cancel()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case _, ok := <-changes:
			if !ok {
				return
			}
		case <-deadline:
			t.Error("delivery document watcher did not close")
			return
		}
	}
}

func TestReviewDeliveryObserverPublishesExternalReportWithoutQueuedWork(t *testing.T) {
	root := t.TempDir()
	a := newWorkflowApp(t, state.NewStore(root), &workflowProvider{})
	seedWorkflowReport(t, a)
	_ = a.currentEvents().take()
	ctx, cancel := context.WithCancel(context.Background())
	changes, err := a.store.WatchReviewChanges(ctx)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	defer closeDeliveryWatch(t, cancel, changes)
	observe := a.reviewDeliveryObserver(a.currentEvents())
	if a.processReviewFeedbackObserved(a.lifecycle.ctx, observe) {
		t.Fatal("empty feedback queue was not idle")
	}
	expectDeliveryInvalidation(t, a, deliveryChange{Kind: "review_feedback", ReviewID: "review"})
	if _, err := state.NewStore(root).PutReviewReport(state.ReviewReport{ID: "another-version", ReviewID: "review", Body: "external fixture report", Source: "fixture"}); err != nil {
		t.Fatal(err)
	}
	awaitReviewEvent(t, changes)
	if a.processReviewFeedbackObserved(a.lifecycle.ctx, observe) {
		t.Fatal("report update created dispatch work")
	}
	expectDeliveryInvalidation(t, a, deliveryChange{Kind: "review_feedback", ReviewID: "review"})
	a.processReviewFeedbackObserved(a.lifecycle.ctx, observe)
	if len(a.currentEvents().take().delivery) != 0 {
		t.Fatal("unchanged review document replayed events")
	}
}
