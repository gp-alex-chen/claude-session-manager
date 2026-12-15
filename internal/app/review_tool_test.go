package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

func reviewToolFixture(t *testing.T, reviewer provider.ID) (*App, *fileTaskProvider, state.ReviewSession, reviewtool.Submit) {
	t.Helper()
	a, p, _ := fileTaskApp(t, provider.Codex)
	rec := state.ReviewSession{ID: "review-tool", ParentID: "codex:" + p.id, ParentName: "原会话", Provider: string(reviewer), RuntimeToken: "review-runtime", ChildID: string(reviewer) + ":01900000-0000-7000-8000-000000000088", Dir: p.dir, Requirement: "核对"}
	var err error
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
			if p.sent != 1 || results[0].TaskID == "" || results[0].TaskID != results[1].TaskID || !strings.Contains(p.text, rec.ReportPath) || !strings.Contains(p.text, state.ReviewTextHash("\ufeff第一版")) || !strings.Contains(p.text, "反馈核对结果") {
				t.Fatal(results, p.sent, p.text)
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
			writePublicationReceipt(t, rec.ReportPath, rec.ID, state.ReviewTextHash("下一版"))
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
