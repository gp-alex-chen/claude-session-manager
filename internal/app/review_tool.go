package app

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

func isAntigravitySessionKey(key string) bool {
	ref, err := provider.DecodeKey(key)
	return err == nil && ref.Provider == provider.Antigravity
}

func isReviewFeedbackParent(key string) bool {
	return isCodexSessionKey(key) || isAntigravitySessionKey(key)
}

// Only a registered reviewer gets a capability. On resume the runtime token
// may differ, so resolve the persisted child rather than a directory or title.
func (a *App) reviewToolForLaunch(kind provider.ID, ref *provider.SessionRef, dir string, launch *reviewLaunchOptions) reviewtool.Submit {
	var expected state.ReviewSession
	if launch != nil {
		expected = launch.record
	} else if ref != nil {
		key, err := provider.EncodeKey(*ref)
		if err != nil {
			return nil
		}
		doc, err := a.store.Reviews()
		if err != nil {
			return nil
		}
		for _, rec := range doc.Sessions {
			if rec.ChildID == key {
				if expected.ID != "" {
					return nil
				}
				expected = rec
			}
		}
	}
	if (kind != provider.Codex && kind != provider.Antigravity) || expected.Provider != string(kind) || !isReviewFeedbackParent(expected.ParentID) || !strings.EqualFold(filepath.Clean(dir), filepath.Clean(expected.Dir)) {
		return nil
	}
	return func(ctx context.Context, child string, req reviewtool.Request, check func() error) reviewtool.Result {
		d := reviewDispatch{ctx: ctx, expected: expected, child: child, check: check}
		return a.submitReviewFeedback(&d, req)
	}
}

type reviewDispatch struct {
	ctx                  context.Context
	expected             state.ReviewSession
	child                string
	check                func() error
	reportID, reportHash string
	file                 InstructionFile
	instruction          string
	resendOf             string
	dispatched           bool
}

var errReviewVersion = errors.New("审核报告尚未交付或版本已变化，请先保存完整报告并发布匹配的 report.ready.json")

func (a *App) validateReviewCaller(d *reviewDispatch) error {
	if err := d.ctx.Err(); err != nil {
		return err
	}
	if err := d.check(); err != nil {
		return err
	}
	current, err := a.reviewContinuationRecord(d.expected.ID)
	if err != nil {
		return err
	}
	if !sameReviewReportTarget(current, d.expected) || current.ChildID != d.child || (d.expected.ChildID != "" && current.ChildID != d.expected.ChildID) {
		return errors.New("审核来源或关联原会话已变化，未发送")
	}
	if d.reportID != "" && current.ReportID != d.reportID {
		return errReviewVersion
	}
	return nil
}

func (a *App) reviewToolPublication(d *reviewDispatch) (reviewfs.ReportPublication, error) {
	if err := a.validateReviewCaller(d); err != nil {
		return reviewfs.ReportPublication{}, err
	}
	dir, err := a.openReviewReportDirectory(d.expected, false)
	if err != nil {
		return reviewfs.ReportPublication{}, err
	}
	defer dir.Close()
	pub, err := reviewfs.ReadReportPublication(dir, d.expected.ID)
	if err != nil {
		return pub, err
	}
	if pub.Body == "" || d.reportHash != "" && d.reportHash != pub.SHA256 {
		return pub, errReviewVersion
	}
	return pub, nil
}

func (a *App) submitReviewFeedback(d *reviewDispatch, req reviewtool.Request) reviewtool.Result {
	failed := func(err error) reviewtool.Result {
		status := "rejected"
		if errors.Is(err, errReviewVersion) {
			status = "report_changed"
		} else if errors.Is(err, provider.ErrReviewTargetBusy) {
			status = "target_busy"
		}
		return reviewtool.Result{Status: status, Message: err.Error()}
	}
	pub, err := a.reviewToolPublication(d)
	if err != nil {
		return failed(err)
	}
	report, _, err := a.publishReport(d.ctx, a.events.Load(), d.expected, pub, true)
	if err != nil {
		return failed(err)
	}
	if report.ID == "" {
		return failed(errReviewVersion)
	}
	d.reportID, d.reportHash = report.ID, pub.SHA256
	d.resendOf = req.ResendOf
	if err = a.validateReviewCaller(d); err != nil {
		return failed(err)
	}
	d.file, err = a.saveReviewFeedbackFile(ReviewFeedbackRequest{ReviewID: d.expected.ID, ReportID: report.ID, Body: req.Feedback, Instruction: req.Instruction}, true)
	if err != nil {
		return failed(err)
	}
	d.instruction = "请读取这份审核报告，并在当前会话反馈核对结果。"
	if req.Feedback != "" || req.Instruction != "" {
		d.instruction = "请按文件中的报告位置读取原始审核报告，结合补充意见和处理要求，在当前会话反馈核对结果。"
	}
	item, err := a.sendFileInstruction("", isAntigravitySessionKey(d.expected.ParentID), d)
	if err != nil {
		if item.Stage == "canceled" {
			r := failed(err)
			r.TaskID = item.ID
			return r
		}
		if item.ID != "" {
			return reviewtool.Result{Status: "unknown", TaskID: item.ID, Message: "投递结果未确认，请查看原会话，禁止自动重发"}
		}
		return failed(err)
	}
	if d.dispatched && item.Stage == "submitted" && isAntigravitySessionKey(d.expected.ParentID) {
		item = a.waitAntigravityReviewReceipt(d.ctx, item)
	}
	if d.dispatched && (item.Stage == "accepted" || item.Stage == "submitted") {
		a.emitReviewReturn(a.events.Load(), d.expected.ID, "feedback:"+item.ID)
	}
	status := item.Stage
	if status == "dispatching" {
		status = "unknown"
		item.Message = "前次接收结果未确认，禁止自动重发"
	} else if status == "submitted" && d.dispatched {
		item.Message = "输入已写入原 AG 会话，接收待核验；请查看原会话，禁止自动重发"
	}
	return reviewtool.Result{Status: status, TargetName: d.expected.ParentName, TaskID: item.ID, Message: item.Message}
}

func (a *App) waitAntigravityReviewReceipt(ctx context.Context, item state.FileTask) state.FileTask {
	updated, err := a.reconcileAntigravityFileTask(item)
	if err == nil && updated.Stage == "accepted" {
		return updated
	}
	timeout := a.review.agReceiptTimeout
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	interval := a.review.agReceiptInterval
	if interval <= 0 {
		interval = 150 * time.Millisecond
	}
	if ctx == nil {
		ctx = context.Background()
	}
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return item
		case <-deadline.C:
			if latest, err := a.reconcileAntigravityFileTask(item); err == nil && latest.Stage == "accepted" {
				return latest
			}
			return item
		case <-ticker.C:
			if latest, err := a.reconcileAntigravityFileTask(item); err == nil && latest.Stage == "accepted" {
				return latest
			}
		}
	}
}

// Under the same cross-instance lock as the send. A fresh model call ID,
// reconnect or lost tool reply must not replay a previous native write.
func (a *App) prepareReviewDispatch(d *reviewDispatch) (state.FileTask, error) {
	if err := a.validateReviewCaller(d); err != nil {
		return state.FileTask{}, err
	}
	items, err := a.store.FileTaskSnapshot()
	if err != nil {
		return state.FileTask{}, err
	}
	for i := len(items) - 1; i >= 0; i-- {
		old := items[i]
		if old.Target != d.expected.ParentID || old.Hash != d.file.Hash || !strings.EqualFold(old.Path, d.file.Path) {
			continue
		}
		if old.Stage == "submitted" && isAntigravitySessionKey(old.Target) {
			if reconciled, recErr := a.reconcileAntigravityFileTask(old); recErr == nil {
				old = reconciled
			}
		}
		switch old.Stage {
		case "accepted":
			if old.ID == d.resendOf {
				// The next accepted task supersedes this receipt. A replay
				// of the same request can no longer authorize another send.
				return a.prepareReviewFile(d)
			}
			old.Stage = "already_sent"
			old.Message = "同一份反馈已被原会话接收，未重复发送"
			return old, nil
		case "submitted":
			old.Message = "同一份反馈已写入原 AG 会话，接收尚待核验，请先核对原会话，未重复发送"
			return old, nil
		case "unknown", "dispatching":
			return old, nil
		}
	}
	if d.resendOf != "" {
		return state.FileTask{}, errors.New("找不到相同反馈的接收回执，未再次发送")
	}
	return a.prepareReviewFile(d)
}

func (a *App) prepareReviewFile(d *reviewDispatch) (state.FileTask, error) {
	return a.PrepareFileInstruction(FileInstructionRequest{Target: d.expected.ParentID, Path: d.file.Path, ExpectedHash: d.file.Hash, Instruction: d.instruction})
}

func (a *App) checkReviewDispatch(d *reviewDispatch, item state.FileTask) error {
	if !strings.EqualFold(filepath.Clean(item.Dir), filepath.Clean(d.expected.Dir)) || item.Target != d.expected.ParentID {
		return errors.New("原会话或项目目录不匹配，未发送")
	}
	if _, err := a.reviewToolPublication(d); err != nil {
		return err
	}
	current, err := readInstructionFile(item.Path)
	if err != nil {
		return err
	}
	if current.Hash != item.Hash || current.Size != item.Size {
		return errors.New("反馈文件已变化，未发送")
	}
	return nil
}
