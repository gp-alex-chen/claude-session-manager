package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

func TestReviewAutoCloseBusyClaimCanRetryWithoutManualClose(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	_ = s.DeleteReviewSession(rec.ID)
	rec.Provider = "codex"
	rec.ChildID = "codex:" + rec.ChildID
	rec.RuntimeToken = "new-codex-review-busy"
	if err := s.PutReviewSession(rec); err != nil {
		t.Fatal(err)
	}
	p.providerID = provider.Codex
	a.providers = provider.NewRegistry()
	_ = a.providers.Register(p)
	claims := 0
	p.closeClaim = func(string, string) bool { claims++; return claims > 1 }
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, s.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	if err := a.terms.StartUnboundWithOptions(rec.RuntimeToken, "fixture", rec.Dir, nil, nil); err != nil {
		t.Fatal(err)
	}
	defer a.terms.CloseAll()
	if err := a.terms.BindIdentity(rec.RuntimeToken, rec.ChildID, true); err != nil {
		t.Fatal(err)
	}
	result, err := a.DeleteNativeReview(rec.ID)
	doc, _ := s.Reviews()
	if err != nil || result.Stage != "close_retry" || p.calls != 0 || len(doc.Deletions) != 0 || !a.terms.IsRunning(rec.RuntimeToken) {
		t.Fatal(result, err, doc, p.calls)
	}
	result, err = a.DeleteNativeReview(rec.ID)
	if err != nil || result.Stage != "deleted" || p.calls != 1 || a.terms.IsRunning(rec.RuntimeToken) {
		t.Fatal(result, err, p.calls)
	}
}

type reviewClosingPTY struct {
	*shutdownPty
	started chan struct{}
	release chan struct{}
	failure error
	once    sync.Once
}

func (p *reviewClosingPTY) Close() error {
	p.once.Do(func() { close(p.started) })
	if p.release != nil {
		<-p.release
	}
	_ = p.shutdownPty.Close()
	return p.failure
}

func TestReviewAutoCloseCleanupAndExitCompleteBeforeNativeDeleteAndRestart(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	var cleanup, exits atomic.Int32
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{Exit: func(string, terminal.ExitInfo) { exits.Add(1) }}, s.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	if err := a.terms.StartWithOptions(rec.RuntimeToken, "fixture", rec.Dir, nil, func() { cleanup.Add(1) }); err != nil {
		t.Fatal(err)
	}
	p.onDelete = func() {
		if cleanup.Load() != 1 || exits.Load() != 1 || a.terms.IsRunning(rec.RuntimeToken) {
			t.Fatal("native deletion preceded cleanup", cleanup.Load(), exits.Load())
		}
	}
	result, err := a.DeleteNativeReview(rec.ID)
	if err != nil || result.Stage != "deleted" {
		t.Fatal(result, err)
	}
	a.Shutdown(context.Background())
	restarted := NewAppWithStore(s)
	doc, err := restarted.LoadReviewState()
	if err != nil || len(doc.Sessions) != 0 || len(restarted.GetOpenSessions()) != 0 {
		t.Fatal(doc, err)
	}
}

func TestReviewAutoCloseCancelsPendingTargetAndWaitsWithoutGlobalLocks(t *testing.T) {
	a, _, p, rec := reviewDeletionFixture(t)
	pending, err := a.beginAgentLaunchForSession(rec.ChildID, context.Background(), 0, rec.ChildID)
	if err != nil {
		t.Fatal(err)
	}
	finished := make(chan ReviewDeleteResult, 1)
	go func() { result, _ := a.DeleteNativeReview(rec.ID); finished <- result }()
	<-pending.ctx.Done()
	// The cancel signal closes while the claim still owns its short-lived
	// locks. Verify both locks become acquirable before pending.done closes,
	// rather than depending on which goroutine runs immediately after cancel.
	unlocked := make(chan struct{})
	go func() {
		a.launch.mu.Lock()
		a.launch.agentMu.Lock()
		a.launch.agentMu.Unlock()
		a.launch.mu.Unlock()
		close(unlocked)
	}()
	select {
	case <-unlocked:
	case <-time.After(5 * time.Second):
		t.Fatal("close wait held a global lock")
	}
	if err := a.commitAgentLaunch(rec.ChildID, pending, func() error { t.Error("late canceled preparation committed"); return nil }); err == nil {
		t.Fatal("canceled preparation accepted")
	}
	a.finishAgentLaunch(rec.ChildID, pending)
	result := <-finished
	if result.Stage != "deleted" || p.calls != 1 {
		t.Fatal(result, p.calls)
	}
}

func TestReviewAutoCloseCanceledWaitDoesNotDeleteOrLetRecoveryBypassCleanup(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	a.lifecycle.ctx = ctx
	pty := &reviewClosingPTY{shutdownPty: newShutdownPty(), started: make(chan struct{}), release: make(chan struct{})}
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, s.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return pty, nil })
	if err := a.terms.Start(rec.RuntimeToken, "fixture", rec.Dir); err != nil {
		t.Fatal(err)
	}
	resultCh := make(chan ReviewDeleteResult, 1)
	go func() { result, _ := a.DeleteNativeReview(rec.ID); resultCh <- result }()
	<-pty.started
	if !a.launch.mu.TryLock() {
		t.Fatal("physical close held app lock")
	}
	a.launch.mu.Unlock()
	cancel()
	result := <-resultCh
	if result.Stage != "close_pending" || p.calls != 0 {
		t.Fatal(result, p.calls)
	}
	checked, err := a.CheckReviewDeletion(rec.ID)
	if err != nil || checked.Stage != "close_pending" {
		t.Fatal(checked, err)
	}
	doc, err := a.LoadReviewState()
	if err != nil || len(doc.Deletions) != 1 || len(doc.Sessions) != 1 {
		t.Fatal(doc, err)
	}
	value, _ := a.review.closeTasks.Load(rec.ID)
	close(pty.release)
	<-value.(*reviewCloseTask).done
	a.Shutdown(context.Background())
	restarted := NewAppWithStore(s)
	restarted.providers = a.providers
	doc, err = restarted.LoadReviewState()
	if err != nil || len(doc.Sessions) != 1 || len(doc.Deletions) != 0 || p.calls != 0 || len(restarted.GetOpenSessions()) != 0 {
		t.Fatal(doc, err, p.calls)
	}
}

func TestReviewAutoCloseFailureNeverCallsNativeDelete(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	pty := &reviewClosingPTY{shutdownPty: newShutdownPty(), started: make(chan struct{}), failure: errors.New("synthetic close failure")}
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, s.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return pty, nil })
	if err := a.terms.Start(rec.RuntimeToken, "fixture", rec.Dir); err != nil {
		t.Fatal(err)
	}
	result, err := a.DeleteNativeReview(rec.ID)
	if err != nil || result.Stage != "close_pending" || p.calls != 0 {
		t.Fatal(result, err, p.calls)
	}
}

func TestReviewAutoCloseJournalFailureAndReadOnlyActionsLeaveRuntimeAlive(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, s.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	if err := a.terms.Start(rec.RuntimeToken, "fixture", rec.Dir); err != nil {
		t.Fatal(err)
	}
	defer a.terms.CloseAll()
	if _, err := a.GetReviewDeleteInfo(rec.ID); err != nil {
		t.Fatal(err)
	}
	_, _ = a.CheckReviewDeletion(rec.ID)
	if _, err := a.LoadReviewState(); err != nil {
		t.Fatal(err)
	}
	if !a.terms.IsRunning(rec.RuntimeToken) || p.calls != 0 {
		t.Fatal("read-only action closed runtime")
	}
	// An existing durable operation makes the second Begin fail before close.
	if err := s.BeginReviewDeletion(rec.ID, rec.ChildID); err != nil {
		t.Fatal(err)
	}
	if _, err := a.DeleteNativeReview(rec.ID); err == nil || !a.terms.IsRunning(rec.RuntimeToken) || p.calls != 0 {
		t.Fatal(err, p.calls)
	}
	if err := os.WriteFile(filepath.Join(rec.Dir, "reviews.json"), []byte("{broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := a.DeleteNativeReview(rec.ID); err == nil || !a.terms.IsRunning(rec.RuntimeToken) {
		t.Fatal(err)
	}
}
