package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

func reviewToolFixture(t *testing.T, reviewer provider.ID) (*App, *fileTaskProvider, state.ReviewSession, reviewtool.Submit) {
	return reviewToolFixtureFor(t, provider.Codex, reviewer)
}

func reviewToolFixtureFor(t *testing.T, parent, reviewer provider.ID) (*App, *fileTaskProvider, state.ReviewSession, reviewtool.Submit) {
	t.Helper()
	a, p, _ := fileTaskApp(t, parent)
	parentKey, err := provider.EncodeKey(provider.SessionRef{Provider: parent, ID: p.id})
	if err != nil {
		t.Fatal(err)
	}
	rec := state.ReviewSession{ID: "review-tool", ParentID: parentKey, ParentName: "原会话", Provider: string(reviewer), RuntimeToken: "review-runtime", ChildID: string(reviewer) + ":01900000-0000-7000-8000-000000000088", Dir: p.dir, Requirement: "核对"}
	rec.ReportPath, err = reviewfs.Path(rec.Dir, rec.ID, "report.md")
	if err != nil {
		t.Fatal(err)
	}
	if err = a.store.PutReviewSession(rec); err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Dir(rec.ReportPath), 0700); err != nil {
		t.Fatal(err)
	}
	writePublicationFile(t, rec.ReportPath, "\ufeff第一版")
	writePublicationReceipt(t, rec.ReportPath, rec.ID, state.ReviewTextHash("\ufeff第一版"))
	launch := &reviewLaunchOptions{record: rec}
	return a, p, rec, a.reviewToolForLaunch(reviewer, nil, p.dir, launch)
}

func TestReviewToolPublishesBeforeWatcherAndDeduplicatesAcrossReopen(t *testing.T) {
	for _, kind := range []provider.ID{provider.Codex, provider.Antigravity} {
		t.Run(string(kind), func(t *testing.T) {
			a, p, rec, submit := reviewToolFixture(t, kind)
			if submit == nil || a.reviewToolForLaunch(kind, nil, p.dir, nil) != nil {
				t.Fatal("wrong tool scope")
			}
			ctx := context.Background()
			check := func() error { return nil }
			var wg sync.WaitGroup
			results := make([]reviewtool.Result, 2)
			for i := range results {
				wg.Add(1)
				go func() { defer wg.Done(); results[i] = submit(ctx, rec.ChildID, reviewtool.Request{}, check) }()
			}
			wg.Wait()
			if p.sent != 1 || results[0].TaskID == "" || results[0].TaskID != results[1].TaskID || !strings.Contains(p.text, rec.ReportPath) || strings.Contains(strings.ToLower(p.text), "sha256") || strings.Contains(p.text, state.ReviewTextHash("\ufeff第一版")) || !strings.Contains(p.text, "反馈核对结果") {
				t.Fatal(results, p.sent, p.text)
			}
			firstTasks, _ := a.store.FileTasks()
			if len(firstTasks) != 1 || firstTasks[0].Hash != state.ReviewTextHash("\ufeff第一版") {
				t.Fatalf("internal task hash not preserved: %+v", firstTasks)
			}
			ref, _ := provider.DecodeKey(rec.ChildID)
			restored := a.reviewToolForLaunch(kind, &ref, p.dir, nil)
			if restored == nil {
				t.Fatal("review tool not available on resume")
			}
			if r := restored(ctx, rec.ChildID, reviewtool.Request{}, check); r.Status != "already_sent" || r.TaskID != results[0].TaskID || p.sent != 1 {
				t.Fatal(r)
			}
			if r := restored(ctx, rec.ChildID, reviewtool.Request{Feedback: "先讨论", Instruction: "请只核对 M1"}, check); r.Status != "accepted" || p.sent != 2 || r.TargetName != rec.ParentName {
				t.Fatal(r)
			}
			tasks, _ := a.store.FileTasks()
			if len(tasks) != 2 || tasks[1].Target != rec.ParentID || tasks[1].ReviewID != "" {
				t.Fatal(tasks)
			}
			b, err := os.ReadFile(tasks[1].Path)
			if err != nil || !strings.Contains(string(b), "先讨论") || !strings.Contains(string(b), "请只核对 M1") || strings.Contains(p.text, "请只核对 M1") {
				t.Fatal(string(b), err)
			}
			if !strings.Contains(string(b), "审核会话补充意见") || strings.Contains(string(b), "用户补充意见") {
				t.Fatal("model commentary mislabeled as user input", string(b))
			}
			writePublicationFile(t, rec.ReportPath, "下一版")
			writeMinimalPublicationReceipt(t, rec.ReportPath, rec.ID)
			if r := restored(ctx, rec.ChildID, reviewtool.Request{}, check); r.Status != "accepted" || p.sent != 3 {
				t.Fatal(r)
			}
		})
	}
}

func TestReviewToolRejectsWrongSourceChangedReportAndCanceledTurn(t *testing.T) {
	for _, failure := range []string{"wrong child", "no receipt", "changed during send", "canceled", "deleted", "wrong dir", "busy", "lost source"} {
		t.Run(failure, func(t *testing.T) {
			a, p, rec, submit := reviewToolFixture(t, provider.Antigravity)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			valid := true
			child := rec.ChildID
			switch failure {
			case "wrong child":
				child = rec.ParentID
			case "no receipt":
				writePublicationFile(t, rec.ReportPath, "新报告没有回执")
			case "changed during send":
				p.beforeDispatch = func() { writePublicationFile(t, rec.ReportPath, "新报告") }
			case "canceled":
				p.beforeDispatch = cancel
			case "deleted":
				p.beforeDispatch = func() {
					if err := a.store.DeleteReviewSession(rec.ID); err != nil {
						t.Fatal(err)
					}
				}
			case "wrong dir":
				p.dir = t.TempDir()
			case "busy":
				p.state = "working"
			case "lost source":
				p.beforeDispatch = func() { valid = false }
			}
			result := submit(ctx, child, reviewtool.Request{Feedback: "审查意见"}, func() error {
				if !valid {
					return errors.New("source changed")
				}
				return nil
			})
			if p.sent != 0 || result.Status == "accepted" || result.Message == "" {
				t.Fatal(failure, result, p.sent)
			}
			if failure == "busy" && result.Status != "target_busy" || failure == "changed during send" && result.Status != "report_changed" {
				t.Fatal(failure, result)
			}
		})
	}
}

func TestReviewToolUnknownNeverAutomaticallyReplays(t *testing.T) {
	_, p, rec, submit := reviewToolFixture(t, provider.Codex)
	p.unknown = true
	for range 2 {
		r := submit(context.Background(), rec.ChildID, reviewtool.Request{}, func() error { return nil })
		if r.Status != "unknown" || r.TaskID == "" || p.sent != 1 {
			t.Fatal(r, p.sent)
		}
	}
}

func TestReviewToolResendUsesLatestReceiptOnce(t *testing.T) {
	_, p, rec, submit := reviewToolFixture(t, provider.Codex)
	send := func(previous string) reviewtool.Result {
		return submit(context.Background(), rec.ChildID, reviewtool.Request{ResendOf: previous}, func() error { return nil })
	}
	if r := send("other-task"); r.Status != "rejected" || p.sent != 0 {
		t.Fatal(r)
	}
	first := send("")
	second := send(first.TaskID)
	if first.Status != "accepted" || second.Status != "accepted" || second.TaskID == first.TaskID || p.sent != 2 {
		t.Fatal(first, second)
	}
	if replay := send(first.TaskID); replay.TaskID != second.TaskID || replay.Status != "already_sent" || p.sent != 2 {
		t.Fatal(replay)
	}
	p.unknown = true
	lost := send(second.TaskID)
	if replay := send(lost.TaskID); replay.Status != "unknown" || p.sent != 3 {
		t.Fatal(lost, replay)
	}
}

type recordingReviewPty struct {
	*shutdownPty
	mu     sync.Mutex
	writes []string
}

func (p *recordingReviewPty) Write(data []byte) (int, error) {
	p.mu.Lock()
	p.writes = append(p.writes, string(data))
	p.mu.Unlock()
	return len(data), nil
}

func (p *recordingReviewPty) writeCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.writes)
}

func TestReviewToolSupportsAntigravityParentWithSameContractAndDeduplication(t *testing.T) {
	for _, reviewer := range []provider.ID{provider.Codex, provider.Antigravity} {
		t.Run(string(reviewer), func(t *testing.T) {
			a, p, rec, submit := reviewToolFixtureFor(t, provider.Antigravity, reviewer)
			if submit == nil {
				t.Fatal("AG parent review tool must be enabled for", reviewer)
			}
			a.review.agReceiptTimeout = 2 * time.Millisecond
			a.review.agReceiptInterval = time.Millisecond
			pty := &recordingReviewPty{shutdownPty: newShutdownPty()}
			a.terms.CloseAll()
			a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, a.store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return pty, nil })
			if err := a.terms.Start(p.token, "fixture", p.dir); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(a.terms.CloseAll)
			ctx := context.Background()
			check := func() error { return nil }

			// Busy AG parent returns target_busy without writing to PTY.
			p.state = "working"
			if r := submit(ctx, rec.ChildID, reviewtool.Request{}, check); r.Status != "target_busy" || pty.writeCount() != 0 {
				t.Fatal("busy AG parent mismatch:", r, pty.writeCount())
			}
			_ = a.currentEvents().take()
			p.state = "idle"

			// Without immediate transcript receipt, concurrent calls write once and return submitted without replaying.
			var wg sync.WaitGroup
			results := make([]reviewtool.Result, 2)
			for i := range results {
				wg.Add(1)
				go func() { defer wg.Done(); results[i] = submit(ctx, rec.ChildID, reviewtool.Request{}, check) }()
			}
			wg.Wait()
			if pty.writeCount() != 2 || results[0].Status != "submitted" || results[0].TaskID == "" || results[0].TaskID != results[1].TaskID {
				t.Fatalf("expected single paste+enter and submitted dedupe, writes=%d results=%#v", pty.writeCount(), results)
			}
			if events := publicationEvents(a.currentEvents()); len(events) != 1 || events[0].ReviewID != rec.ID || events[0].ReportID != "feedback:"+results[0].TaskID {
				t.Fatalf("dispatched review feedback did not emit return flow event: %+v", events)
			}
			// resendOf must be rejected while delivery is still unconfirmed (submitted).
			if r := submit(ctx, rec.ChildID, reviewtool.Request{ResendOf: results[0].TaskID}, check); r.Status != "submitted" || pty.writeCount() != 2 {
				t.Fatalf("unconfirmed submitted task must not resend: %#v writes=%d", r, pty.writeCount())
			}
			if events := publicationEvents(a.currentEvents()); len(events) != 0 {
				t.Fatalf("deduplicated submitted reply unexpectedly emitted return event: %+v", events)
			}

			// Once transcript records receipt, reopen reconciles submitted -> accepted and returns already_sent.
			p.receipt = "step:7"
			ref, _ := provider.DecodeKey(rec.ChildID)
			restored := a.reviewToolForLaunch(reviewer, &ref, p.dir, nil)
			if restored == nil {
				t.Fatal("AG parent review tool not available on resume")
			}
			if r := restored(ctx, rec.ChildID, reviewtool.Request{}, check); r.Status != "already_sent" || r.TaskID != results[0].TaskID || pty.writeCount() != 2 {
				t.Fatalf("expected reconciled already_sent, got %#v writes=%d", r, pty.writeCount())
			}
			if events := publicationEvents(a.currentEvents()); len(events) != 0 {
				t.Fatalf("already_sent unexpectedly emitted return event: %+v", events)
			}

			// Explicit resendOf on accepted task sends once more and immediately reports accepted via receipt.
			resent := restored(ctx, rec.ChildID, reviewtool.Request{ResendOf: results[0].TaskID}, check)
			if resent.Status != "accepted" || resent.TaskID == results[0].TaskID || pty.writeCount() != 4 {
				t.Fatalf("expected accepted resend, got %#v writes=%d", resent, pty.writeCount())
			}
			if events := publicationEvents(a.currentEvents()); len(events) != 1 || events[0].ReportID != "feedback:"+resent.TaskID {
				t.Fatalf("accepted resend did not emit return event: %+v", events)
			}
			// Feedback + instruction writes feedback file and returns accepted with parent target name.
			if r := restored(ctx, rec.ChildID, reviewtool.Request{Feedback: "请核对边界", Instruction: "只检查第一项"}, check); r.Status != "accepted" || r.TargetName != rec.ParentName || pty.writeCount() != 6 {
				t.Fatalf("expected accepted feedback, got %#v writes=%d", r, pty.writeCount())
			}
			if events := publicationEvents(a.currentEvents()); len(events) != 1 || events[0].ReviewID != rec.ID || !strings.HasPrefix(events[0].ReportID, "feedback:") {
				t.Fatalf("accepted feedback with opinion did not emit return event: %+v", events)
			}
		})
	}
}
