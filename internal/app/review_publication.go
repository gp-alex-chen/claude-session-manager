package app

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/winwatch"
)

// The same publication contract is passed to every reviewer, including a
// continuation of a legacy review. It requires no CLI-specific integration.
func reviewPublicationInstruction(rec state.ReviewSession, reportPath string) string {
	return fmt.Sprintf("\n\n自动交付：仅在本轮完整报告（UTF-8，最多 64 KiB）保存完毕后，计算 report.md 实际文件字节的 SHA-256（含 BOM，如存在）。最后将下面的 JSON 写入回执文件：\n%s\n{\"reviewId\":%q,\"sha256\":\"<报告实际 SHA-256 的64位十六进制值>\"}\n请填真实哈希，不要照抄占位符；再次修改报告时应重新生成对应回执。报告尚未完成、无法核验或权限不足时不要发布回执。不需要修改 CLI 配置或提升权限。", filepath.Join(filepath.Dir(reportPath), reviewfs.ReportReceiptName), rec.ID)
}

func (a *App) openReviewReportDirectory(rec state.ReviewSession, create bool) (*reviewfs.Dir, error) {
	path, err := a.reviewReportPath(rec)
	if err != nil {
		return nil, err
	}
	if rec.ReportPath != "" {
		return reviewfs.Open(rec.Dir, rec.ID, create)
	}
	// The legacy path is derived by the Store, not supplied by a receipt.
	root := filepath.Dir(filepath.Dir(filepath.Dir(path)))
	return reviewfs.OpenLegacy(root, rec.ID, create)
}

type reviewReportObserver struct {
	app          *App
	ctx          context.Context
	dispatcher   *eventDispatcher
	record       state.ReviewSession
	baseline     bool
	baselineHash string
	confirmed    string
	lastError    string
}

func newReviewReportObserver(a *App, ctx context.Context, d *eventDispatcher, rec state.ReviewSession, historical bool) *reviewReportObserver {
	return &reviewReportObserver{app: a, ctx: ctx, dispatcher: d, record: rec, baseline: historical}
}

func (o *reviewReportObserver) retry(err error) bool {
	if o.ctx.Err() != nil {
		return false
	}
	message := err.Error()
	if message != o.lastError {
		o.app.log("确认审核报告交付失败: " + o.record.ID + ": " + message)
		o.lastError = message
	}
	return true
}

// scan is called initially after watch registration, and on relevant file
// changes. It never falls back to native transcript reads or terminal state.
func (o *reviewReportObserver) scan() bool {
	if o.ctx.Err() != nil {
		return false
	}
	dir, err := o.app.openReviewReportDirectory(o.record, false)
	if os.IsNotExist(err) {
		return false
	}
	if err != nil {
		return o.retry(err)
	}
	defer dir.Close()
	publication, err := reviewfs.ReadReportPublication(dir, o.record.ID)
	if o.baseline && (err == nil || publication.SHA256 != "") {
		// Hash-bound suppression survives a transient report/state write error
		// during startup. A later genuinely different receipt may animate.
		o.baselineHash = publication.SHA256
		o.baseline = false
	}
	if err != nil {
		return o.retry(err)
	}
	if publication.Body == "" || publication.SHA256 == o.confirmed || o.ctx.Err() != nil {
		o.lastError = ""
		return false
	}
	report, added, err := o.app.store.PublishReviewReport(o.record, state.ReviewReport{
		ID: uuid.NewString(), ReviewID: o.record.ID, Body: publication.Body,
		Source: "审核报告文件", SourceID: state.ReviewTextHash(publication.Body), CreatedAt: time.Now().UTC().Format(time.RFC3339Nano),
	})
	if err != nil {
		return o.retry(err)
	}
	o.confirmed, o.lastError = publication.SHA256, ""
	if !added || o.ctx.Err() != nil {
		return false
	}
	o.app.acceptEventOn(o.dispatcher, provider.Event{Kind: provider.EventDeliveryChanged, DeliveryKind: "review_feedback", ReviewID: o.record.ID})
	if publication.SHA256 != o.baselineHash {
		o.app.acceptEventOn(o.dispatcher, provider.Event{Kind: provider.EventDeliveryChanged, DeliveryKind: "review_report", ReviewID: o.record.ID, ReportID: report.ID})
	}
	return false
}

// A single review journal observer owns these watches; only registered
// review directories are monitored, never a project tree or all user files.
type reviewReportWatch struct {
	record state.ReviewSession
	cancel context.CancelFunc
	done   chan struct{}
}

type reviewReportWatches struct {
	app         *App
	ctx         context.Context
	dispatcher  *eventDispatcher
	watches     map[string]reviewReportWatch
	initialized bool
}

func newReviewReportWatches(a *App, ctx context.Context, d *eventDispatcher) *reviewReportWatches {
	return &reviewReportWatches{app: a, ctx: ctx, dispatcher: d, watches: make(map[string]reviewReportWatch)}
}

func sameReviewReportTarget(a, b state.ReviewSession) bool {
	// Native pairing must not restart the publication observer or discard its
	// startup baseline. The artifact belongs to the durable review record.
	return a.ID == b.ID && a.ParentID == b.ParentID && a.RuntimeToken == b.RuntimeToken &&
		a.Dir == b.Dir && a.ReportPath == b.ReportPath && a.Provider == b.Provider
}

func (w *reviewReportWatches) observe(doc state.ReviewState) {
	if w.ctx.Err() != nil {
		return
	}
	deleting := make(map[string]bool, len(doc.Deletions))
	for _, op := range doc.Deletions {
		deleting[op.ReviewID] = true
	}
	desired := make(map[string]state.ReviewSession)
	for _, rec := range doc.Sessions {
		if !deleting[rec.ID] {
			desired[rec.ID] = rec
		}
	}
	for id, watched := range w.watches {
		if rec, exists := desired[id]; !exists || !sameReviewReportTarget(rec, watched.record) {
			watched.cancel()
			<-watched.done
			delete(w.watches, id)
		}
	}
	var initialScans []<-chan struct{}
	for id, rec := range desired {
		if _, exists := w.watches[id]; exists {
			continue
		}
		path, err := w.app.reviewReportPath(rec)
		if err != nil {
			continue
		}
		// Don't start a polling job for a legacy review with no material
		// directory. Preparing a continuation wakes the journal again.
		dir, err := w.app.openReviewReportDirectory(rec, false)
		if err != nil {
			continue
		}
		dir.Close()
		ctx, cancel := context.WithCancel(w.ctx)
		watched := reviewReportWatch{record: rec, cancel: cancel, done: make(chan struct{})}
		w.watches[id] = watched
		observer := newReviewReportObserver(w.app, ctx, w.dispatcher, rec, !w.initialized)
		ready := make(chan struct{})
		if !w.initialized {
			initialScans = append(initialScans, ready)
		}
		go func() {
			defer close(watched.done)
			observer.run(filepath.Dir(path), ready)
		}()
	}
	// Establish all startup baselines before broadcasting the journal's first
	// snapshot. A report written after that point is not historical merely
	// because its individual goroutine was scheduled late.
	for _, ready := range initialScans {
		select {
		case <-ready:
		case <-w.ctx.Done():
			return
		}
	}
	w.initialized = true
}

func (w *reviewReportWatches) close() {
	for _, watched := range w.watches {
		watched.cancel()
	}
	for _, watched := range w.watches {
		<-watched.done
	}
	clear(w.watches)
}

func (o *reviewReportObserver) run(directory string, ready chan struct{}) {
	var initiallyScanned bool
	finishInitialScan := func() {
		if !initiallyScanned {
			initiallyScanned = true
			close(ready)
		}
	}
	defer finishInitialScan()
	var changes <-chan struct{}
	defer func() {
		// WatchDir closes only after its native request/handles are reaped.
		if changes != nil {
			for range changes {
			}
		}
	}()
	runReviewFeedbackLoop(o.ctx, nil, func() <-chan struct{} {
		watch, err := winwatch.WatchDir(o.ctx, directory, func(name string) bool {
			return strings.EqualFold(name, "report.md") || strings.EqualFold(name, reviewfs.ReportReceiptName)
		})
		changes = watch
		if err != nil {
			o.retry(err)
		}
		return watch
	}, func() bool {
		retry := o.scan()
		finishInitialScan()
		return retry
	}, func() (<-chan time.Time, func()) {
		// Normal delivery is event-driven; only failed I/O/registration gets
		// a slow recovery clock. A stale or incomplete receipt waits for the
		// next relevant file change instead of spinning.
		timer := time.NewTimer(2 * time.Second)
		return timer.C, func() { timer.Stop() }
	})
}
