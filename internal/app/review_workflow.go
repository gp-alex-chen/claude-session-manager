package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type ReviewFeedbackView struct {
	Review         state.ReviewSession    `json:"review"`
	Report         *state.ReviewReport    `json:"report"`
	Feedback       []state.ReviewFeedback `json:"feedback"`
	ReportPath     string                 `json:"reportPath"`
	CanAutoSend    bool                   `json:"canAutoSend"`
	CapabilityNote string                 `json:"capabilityNote"`
	CanSendFile    bool                   `json:"canSendFile"`
	FileTasks      []state.FileTask       `json:"fileTasks"`
}

type ReviewFeedbackRequest struct {
	ReviewID    string `json:"reviewId"`
	ReportID    string `json:"reportId"`
	Body        string `json:"body"`
	Instruction string `json:"instruction"`
}

func findReviewSession(doc state.ReviewState, id string) (state.ReviewSession, error) {
	for _, rec := range doc.Sessions {
		if rec.ID == id {
			return rec, nil
		}
	}
	return state.ReviewSession{}, errors.New("审核会话不存在")
}

func (a *App) reviewRecord(id string) (state.ReviewSession, error) {
	doc, err := a.store.Reviews()
	if err != nil {
		return state.ReviewSession{}, err
	}
	return findReviewSession(doc, id)
}

func boundedReviewExcerpt(text provider.ReviewText) provider.ReviewText {
	if len(text.Text) > 8<<10 {
		body := text.Text[:8<<10]
		for !utf8.ValidString(body) {
			body = body[:len(body)-1]
		}
		text.Text, text.Truncated = body, true
	}
	return text
}

func (a *App) GetReviewHandoff(key, dir string) (provider.ReviewText, error) {
	ref, err := provider.DecodeKey(key)
	if err != nil {
		return provider.ReviewText{}, err
	}
	p, err := a.providers.Lookup(ref.Provider)
	if err != nil {
		return provider.ReviewText{}, err
	}
	reader, ok := p.(provider.ReviewTextSource)
	if !ok {
		return provider.ReviewText{}, errors.New("此 Agent 暂无可靠的最近回复读取接口；可添加交付文件，审核者无需读取原会话全文")
	}
	text, err := reader.ReadReviewText(a.runtimeContext(), ref.ID, dir)
	return boundedReviewExcerpt(text), err
}

func (a *App) ChooseReviewArtifact() (provider.ReviewText, error) {
	path, err := a.fileTasks.choose(a.runtimeContext(), runtime.OpenDialogOptions{Title: "选择交付文件"})
	if err != nil || path == "" {
		return provider.ReviewText{}, err
	}
	f, err := os.Open(path)
	if err != nil {
		return provider.ReviewText{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return provider.ReviewText{}, errors.New("请选择普通交付文件")
	}
	if info.Size() > 64<<20 {
		return provider.ReviewText{}, errors.New("单个交付文件最多64 MiB")
	}
	hash := sha256.New()
	n, err := io.Copy(hash, io.LimitReader(f, (64<<20)+1))
	if err != nil || n > 64<<20 {
		if err == nil {
			err = errors.New("交付文件在读取时已变大，请重新选择")
		}
		return provider.ReviewText{}, err
	}
	text := fmt.Sprintf("交付文件：%s\nSHA256：%s\n请直接读取该文件；若摘要已变化，请先说明版本差异。", path, hex.EncodeToString(hash.Sum(nil)))
	return provider.ReviewText{Text: text, Source: "用户选择的交付文件"}, nil
}

func (a *App) GetReviewFeedbackView(id string) (ReviewFeedbackView, error) {
	doc, err := a.store.Reviews()
	if err != nil {
		return ReviewFeedbackView{}, err
	}
	rec, err := findReviewSession(doc, id)
	if err != nil {
		return ReviewFeedbackView{}, err
	}
	view := ReviewFeedbackView{Review: rec, Feedback: []state.ReviewFeedback{}}
	view.ReportPath, err = a.reviewReportPath(rec)
	if err != nil {
		return ReviewFeedbackView{}, err
	}
	ref, err := provider.DecodeKey(rec.ParentID)
	if err == nil {
		p, _ := a.providers.Lookup(ref.Provider)
		_, view.CanAutoSend = p.(provider.ReviewMessageSender)
		view.CanSendFile = p != nil && (ref.Provider == provider.Codex || ref.Provider == provider.Antigravity)
	}
	if !view.CanAutoSend {
		view.CapabilityNote = "此 Agent 暂无可靠的自动接收回执。可保存反馈和报告，暂不向终端自动输入。"
	} else {
		view.CapabilityNote = "确认后排队发送；原会话已关闭时恢复原身份，执行或审批期间等待。已接收不代表处理完成。"
	}
	if view.CanSendFile {
		view.CapabilityNote = "回传会先保存工作目录中的反馈文件，再确认发送给已打开的原会话；已接收不代表处理完成。"
	}
	for _, report := range doc.Reports {
		if report.ReviewID == id && (rec.ReportID == "" || report.ID == rec.ReportID) {
			copy := report
			view.Report = &copy
		}
	}
	for _, feedback := range doc.Feedback {
		if feedback.ReviewID == id {
			view.Feedback = append(view.Feedback, feedback)
		}
	}
	view.FileTasks = []state.FileTask{}
	if view.CanSendFile {
		files, readErr := a.ListFileInstructions(rec.ParentID)
		if readErr != nil {
			return ReviewFeedbackView{}, readErr
		}
		projectPath, pathErr := reviewfs.Path(rec.Dir, rec.ID, "report.md")
		if pathErr == nil {
			for _, item := range files {
				if strings.EqualFold(filepath.Clean(item.Path), view.ReportPath) || strings.EqualFold(filepath.Dir(item.Path), filepath.Dir(projectPath)) && strings.HasPrefix(filepath.Base(item.Path), "feedback-") {
					view.FileTasks = append(view.FileTasks, item)
				}
			}
		}
	}
	return view, nil
}

func (a *App) CaptureReviewReport(id string) (state.ReviewReport, error) {
	rec, err := a.reviewRecord(id)
	if err != nil {
		return state.ReviewReport{}, err
	}
	path, err := a.reviewReportPath(rec)
	if err != nil {
		return state.ReviewReport{}, err
	}
	var reportDir *reviewfs.Dir
	if rec.ReportPath != "" {
		var lockErr error
		reportDir, lockErr = reviewfs.Open(rec.Dir, rec.ID, false)
		if lockErr != nil && !os.IsNotExist(lockErr) {
			return state.ReviewReport{}, lockErr
		}
		if reportDir != nil {
			defer reportDir.Close()
		}
	}
	text := provider.ReviewText{Source: "审核报告文件"}
	if info, statErr := os.Lstat(path); statErr == nil {
		if !info.Mode().IsRegular() || info.Size() > 64<<10 {
			return state.ReviewReport{}, errors.New("报告必须是普通 UTF-8 文件，且最多64 KiB")
		}
		for _, dir := range []string{filepath.Dir(path), filepath.Dir(filepath.Dir(path))} {
			entry, statErr := os.Lstat(dir)
			if statErr != nil || !entry.IsDir() || entry.Mode()&os.ModeSymlink != 0 {
				return state.ReviewReport{}, errors.New("审核报告目录已变化，请检查")
			}
		}
		var file *os.File
		var openErr error
		if rec.ReportPath != "" {
			if reportDir == nil {
				return state.ReviewReport{}, errors.New("审核报告目录刚变化，请重新读取")
			}
			file, openErr = reportDir.OpenFile("report.md", false)
		} else {
			file, openErr = os.Open(path)
		}
		if openErr != nil {
			return state.ReviewReport{}, openErr
		}
		text.Text, err = reviewfs.ReadReportText(file, reportDir)
		if err != nil {
			return state.ReviewReport{}, err
		}
		text.SourceID = state.ReviewTextHash(text.Text)
	} else if !os.IsNotExist(statErr) {
		return state.ReviewReport{}, statErr
	} else {
		if rec.ChildID == "" {
			return state.ReviewReport{}, errors.New("审核尚未保存报告或确认原生身份，请完成审核后再读取")
		}
		text, err = a.GetReviewHandoff(rec.ChildID, rec.Dir)
		if err != nil {
			return state.ReviewReport{}, fmt.Errorf("尚未找到报告；可在审核会话要求保存到 %s：%w", path, err)
		}
		if text.Truncated {
			return state.ReviewReport{}, errors.New("最近回复较长，未保存截断报告；请让审核会话将完整报告写入指定文件")
		}
		if rec.ReportPath != "" {
			if _, err = reviewfs.Write(rec.Dir, rec.ID, "report.md", text.Text); err != nil {
				return state.ReviewReport{}, err
			}
		}
	}
	report, err := a.store.PutReviewReport(state.ReviewReport{ID: uuid.NewString(), ReviewID: rec.ID, Body: text.Text, Source: text.Source, SourceID: text.SourceID, CreatedAt: time.Now().UTC().Format(time.RFC3339Nano)})
	if err == nil {
		a.review.noteManualReport(report.ID)
		a.signalReviewDelivery(rec.ID)
	}
	return report, err
}

// Preparing a feedback file never queues or sends it. The manual panel keeps
// its existing format and owns the editor confirmation for an AG recipient.
func (a *App) SaveReviewFeedbackFile(req ReviewFeedbackRequest) (InstructionFile, error) {
	return a.saveReviewFeedbackFile(req, false)
}

func (a *App) saveReviewFeedbackFile(req ReviewFeedbackRequest, fromReviewer bool) (InstructionFile, error) {
	doc, err := a.store.Reviews()
	if err != nil {
		return InstructionFile{}, err
	}
	rec, err := findReviewSession(doc, req.ReviewID)
	if err != nil {
		return InstructionFile{}, err
	}
	if len(req.Body) > 64<<10 || !utf8.ValidString(req.Body) || strings.ContainsRune(req.Body, 0) || len(req.Instruction) > 4<<10 || !utf8.ValidString(req.Instruction) || strings.ContainsRune(req.Instruction, 0) {
		return InstructionFile{}, errors.New("反馈内容或处理要求无效")
	}
	var selected *state.ReviewReport
	for _, report := range doc.Reports {
		if report.ID == req.ReportID && report.ReviewID == rec.ID {
			copy := report
			selected = &copy
		}
	}
	if selected == nil {
		return InstructionFile{}, errors.New("报告版本不存在，请重新读取报告")
	}
	for _, deletion := range doc.Deletions {
		if deletion.ReviewID == rec.ID {
			return InstructionFile{}, errors.New("审核正在删除，未生成反馈文件")
		}
	}
	for _, old := range doc.Feedback {
		same := old.Body == req.Body && old.Instruction == req.Instruction || strings.TrimSpace(req.Body) == "" && strings.TrimSpace(req.Instruction) == "" && old.Body == selected.Body
		if old.ReviewID == rec.ID && old.ReportID == req.ReportID && same && (old.Stage == "queued" || old.Stage == "dispatching" || old.Stage == "unknown") {
			return InstructionFile{}, errors.New("这份反馈已有待发送、发送中或结果未知的记录，请先取消或核对，避免重复回传")
		}
	}
	reportFile, err := a.confirmedReviewReportFile(rec, *selected)
	if err != nil {
		return InstructionFile{}, err
	}
	if strings.TrimSpace(req.Body) == "" && strings.TrimSpace(req.Instruction) == "" {
		return reportFile, nil
	}
	body := fmt.Sprintf("# 审核反馈\n\n审核 ID：%s\n报告版本：%s\n目标原会话：%s\n\n## 原始审核报告\n\n请读取报告文件：%s\n文件 SHA256：%s\n若文件内容已变化，请先说明版本差异。\n\n", rec.ID, req.ReportID, rec.ParentID, reportFile.Path, reportFile.Hash)
	comments, instructions := "用户补充意见", "用户的处理要求"
	if fromReviewer {
		comments, instructions = "审核会话补充意见", "审核会话转述的处理要求"
	}
	if strings.TrimSpace(req.Body) != "" {
		body += "## " + comments + "\n\n" + req.Body + "\n\n"
	}
	if strings.TrimSpace(req.Instruction) != "" {
		body += "## " + instructions + "\n\n" + req.Instruction + "\n"
	}
	id := state.ReviewTextHash(body)
	path, err := reviewfs.Write(rec.Dir, rec.ID, "feedback-"+id+".md", body)
	if err != nil {
		return InstructionFile{}, err
	}
	return InstructionFile{Path: path, Hash: id, Size: int64(len(body))}, nil
}

func (a *App) QueueReviewFeedback(req ReviewFeedbackRequest) (state.ReviewFeedback, error) {
	item, err := a.store.QueueReviewFeedback(state.ReviewFeedback{ID: uuid.NewString(), ReviewID: req.ReviewID, ReportID: req.ReportID, Body: req.Body, Instruction: req.Instruction, CreatedAt: time.Now().UTC().Format(time.RFC3339Nano)})
	if err != nil {
		return state.ReviewFeedback{}, err
	}
	a.signalReviewDelivery(item.ReviewID)
	if item.Stage == "queued" {
		// Notify even if the material write below fails. The durable record
		// is sufficient for the worker to repair the derived file.
		defer a.signalReviewFeedback()
	}
	// The durable record is the source of truth; this material can be repaired
	// from it if a process exits before the file is committed.
	if _, err = a.store.WriteReviewMaterial(item.ID, "feedback", reviewFeedbackBody(item)); err != nil {
		return item, fmt.Errorf("反馈已保存，但材料写入失败，尚未发送：%w", err)
	}
	return item, nil
}

func (a *App) CancelReviewFeedback(id string) error {
	doc, err := a.store.ReviewDispatchSnapshot()
	if err != nil {
		return err
	}
	for _, item := range doc.Feedback {
		if item.ID != id {
			continue
		}
		changed, err := a.transitionReviewFeedback(item, "queued", "canceled", "用户已取消", "")
		if err != nil {
			return err
		}
		if changed {
			a.signalReviewFeedback()
			return nil
		}
		break
	}
	return errors.New("该反馈已开始发送或已接收，不能取消")
}

func (a *App) signalReviewDelivery(id string) {
	a.acceptProviderEvent(provider.Event{Kind: provider.EventDeliveryChanged, DeliveryKind: "review_feedback", ReviewID: id})
}

func (a *App) transitionReviewFeedback(item state.ReviewFeedback, from, to, message, turnID string) (bool, error) {
	changed, err := a.store.TransitionReviewFeedback(item.ID, from, to, message, turnID)
	if err == nil && changed {
		a.signalReviewDelivery(item.ReviewID)
	}
	return changed, err
}

func (a *App) signalReviewFeedback() {
	a.review.signalFeedback()
}

func (c *reviewCoordinator) signalFeedback() {
	select {
	case c.feedbackWake <- struct{}{}:
	default:
	}
}

func reviewFeedbackBody(item state.ReviewFeedback) string {
	return fmt.Sprintf("# 审核反馈\n\n反馈 ID：%s\n审核 ID：%s\n报告版本：%s\n目标原会话：%s\n\n## 用户的处理要求\n\n%s\n\n## 用户确认的审核意见\n\n%s\n", item.ID, item.ReviewID, item.ReportID, item.ParentID, item.Instruction, item.Body)
}

func (a *App) recoverReviewFeedback() {
	a.review.workflowMu.Lock()
	defer a.review.workflowMu.Unlock()
	doc, err := a.store.ReviewDispatchSnapshot()
	if err != nil {
		a.log("读取审核反馈状态失败: " + err.Error())
		return
	}
	needed := false
	for _, item := range doc.Feedback {
		needed = needed || item.Stage == "dispatching"
	}
	if !needed {
		return
	}
	if err := a.store.RecoverReviewFeedback(); err != nil {
		a.log("恢复审核反馈状态失败: " + err.Error())
		return
	}
	for _, item := range doc.Feedback {
		if item.Stage == "dispatching" {
			a.signalReviewDelivery(item.ReviewID)
		}
	}
}

type reviewDeliveryStamp struct {
	kind, id, reportID, stage, message, turnID string
	restoreAttempted                           bool
}

func (a *App) reviewDeliveryObserver(dispatcher *eventDispatcher) func(state.ReviewState) {
	observe := deliverySnapshotObserver[reviewDeliveryStamp](func(id string) {
		a.acceptEventOn(dispatcher, provider.Event{Kind: provider.EventDeliveryChanged, DeliveryKind: "review_feedback", ReviewID: id})
	})
	return func(doc state.ReviewState) {
		views := map[string][]reviewDeliveryStamp{}
		for _, rec := range doc.Sessions {
			views[rec.ID] = append(views[rec.ID], reviewDeliveryStamp{kind: "session", id: rec.ID, reportID: rec.ReportID})
		}
		for _, report := range doc.Reports {
			views[report.ReviewID] = append(views[report.ReviewID], reviewDeliveryStamp{kind: "report", id: report.ID, reportID: report.Hash})
		}
		for _, item := range doc.Feedback {
			views[item.ReviewID] = append(views[item.ReviewID], reviewDeliveryStamp{
				kind: "feedback", id: item.ID, reportID: item.ReportID, stage: item.Stage,
				message: item.Message, turnID: item.TurnID, restoreAttempted: item.RestoreAttempted,
			})
		}
		observe(views)
	}
}

func (a *App) runReviewFeedback(ctx context.Context) {
	dispatcher := a.currentEvents()
	observe := a.reviewDeliveryObserver(dispatcher)
	publications := newReviewReportWatches(a, ctx, dispatcher)
	defer publications.close()
	runReviewFeedbackLoop(ctx, a.review.feedbackWake, func() <-chan struct{} {
		changes, err := a.store.WatchReviewChanges(ctx)
		if err != nil && ctx.Err() == nil {
			a.log("监听审核状态变化失败，暂时定时检查: " + err.Error())
		}
		return changes
	}, func() bool {
		return a.processReviewFeedbackObserved(ctx, func(doc state.ReviewState) {
			publications.observe(doc)
			observe(doc)
		})
	}, func() (<-chan time.Time, func()) {
		timer := time.NewTimer(time.Second)
		return timer.C, func() { timer.Stop() }
	})
}

// The retry clock is only armed when work remains or the OS watcher is
// unavailable. While queued, keep the coalesced filesystem signal buffered:
// our own state writes must not turn the retry loop into a hot loop.
func runReviewFeedbackLoop(ctx context.Context, wake <-chan struct{}, watch func() <-chan struct{}, scan func() bool, retry func() (<-chan time.Time, func())) {
	waitForRetry := func() {
		tick, stop := retry()
		defer stop()
		select {
		case <-ctx.Done():
		case <-wake:
		case <-tick:
		}
	}
	var changes <-chan struct{}
	for ctx.Err() == nil {
		if changes == nil {
			changes = watch()
		}
		active := scan()
		if ctx.Err() != nil {
			return
		}
		if active || changes == nil {
			waitForRetry()
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-wake:
		case _, ok := <-changes:
			if !ok {
				changes = nil
				// A failed rearm/closed watcher must not cause a rapid
				// register-scan-close loop. Re-register after a retry.
				waitForRetry()
			}
		}
	}
}

func (a *App) reviewFeedbackCurrent(ctx context.Context) bool {
	return a.lifecycle.runningContext(ctx)
}

func hasQueuedReviewFeedback(doc state.ReviewState) bool {
	for _, item := range doc.Feedback {
		if item.Stage == "queued" {
			return true
		}
	}
	return false
}

func (a *App) processReviewFeedback(ctx context.Context) bool {
	return a.processReviewFeedbackObserved(ctx, nil)
}

func (a *App) processReviewFeedbackObserved(ctx context.Context, observe func(state.ReviewState)) bool {
	if !a.reviewFeedbackCurrent(ctx) {
		return false
	}
	doc, err := a.store.ReviewDispatchSnapshot()
	if err != nil {
		return true // A failed scan cannot prove there is no work.
	}
	if observe != nil {
		observe(doc)
	}
	if !hasQueuedReviewFeedback(doc) {
		return false
	}
	a.review.workflowMu.Lock()
	defer a.review.workflowMu.Unlock()
	if !a.reviewFeedbackCurrent(ctx) {
		return false
	}
	if err := a.store.WithReviewDispatchLock(func() error { a.processReviewFeedbackLocked(ctx); return nil }); err != nil {
		a.log("获取反馈投递锁失败: " + err.Error())
		return true
	}
	// A new queue entry or cancellation may have arrived during dispatch.
	// Read once more, never cache the snapshot across scans.
	doc, err = a.store.ReviewDispatchSnapshot()
	if err == nil && observe != nil {
		observe(doc)
	}
	return err != nil || hasQueuedReviewFeedback(doc)
}

func (a *App) processReviewFeedbackLocked(ctx context.Context) {
	if !a.reviewFeedbackCurrent(ctx) {
		return
	}
	doc, err := a.store.ReviewDispatchSnapshot()
	if err != nil {
		return
	}
	for _, item := range doc.Feedback {
		if item.Stage != "queued" || !a.reviewFeedbackCurrent(ctx) {
			continue
		}
		rec, recErr := findReviewSession(doc, item.ReviewID)
		if recErr != nil || rec.ParentID != item.ParentID {
			a.transitionReviewFeedback(item, "queued", "canceled", "审核关系已移除，反馈未发送", "")
			continue
		}
		blocked := false
		for _, deletion := range doc.Deletions {
			blocked = blocked || deletion.ReviewID == item.ReviewID
		}
		if blocked {
			continue
		}
		ref, err := provider.DecodeKey(item.ParentID)
		if err != nil {
			continue
		}
		p, err := a.providers.Lookup(ref.Provider)
		if err != nil {
			continue
		}
		sender, ok := p.(provider.ReviewMessageSender)
		if !ok {
			a.updateReviewFeedbackWaiting(item, "此 Agent 暂不支持带回执的自动投递，反馈已保留，未向终端输入")
			continue
		}
		open := false
		for _, token := range a.terms.RuntimeTokens() {
			open = open || token == item.ParentID || a.terms.IsSession(token, item.ParentID)
		}
		if !open {
			verifier, ok := p.(provider.ReviewResumeVerifier)
			if !ok {
				a.updateReviewFeedbackWaiting(item, "暂不能核验原生恢复目标，请手动打开原会话")
				continue
			}
			if err := verifier.VerifyReviewResume(ctx, ref.ID, rec.Dir); err != nil {
				a.updateReviewFeedbackWaiting(item, "原会话尚不能恢复："+err.Error())
				continue
			}
			claimed, err := a.store.ClaimReviewRestore(item.ID)
			if err != nil || !claimed {
				a.updateReviewFeedbackWaiting(item, "已尝试恢复，请打开原会话后继续；不会反复启动终端")
				continue
			}
			a.signalReviewDelivery(item.ReviewID)
			// StartSession resumes the exact native reference and never falls
			// back to a fresh conversation on missing or mismatched history.
			if _, err := a.StartSession(item.ParentID, rec.Dir); err != nil {
				a.updateReviewFeedbackWaiting(item, "恢复原会话失败，反馈保留待发送："+err.Error())
				continue
			}
		}
		path, err := a.store.WriteReviewMaterial(item.ID, "feedback", reviewFeedbackBody(item))
		if err != nil {
			a.updateReviewFeedbackWaiting(item, "反馈材料尚未就绪："+err.Error())
			continue
		}
		message := fmt.Sprintf("[TheOne 审核反馈 %s]\n这是用户确认回传的独立审核意见，目标为本会话。\n完整反馈文件：%s\n报告版本：%s\n请读取该文件，按其中的用户处理要求核对意见；有异议请说明依据。不必读取审核会话的完整历史。", item.ID, path, item.ReportID)
		attempted := false
		receipt, sendErr := sender.SendReviewMessage(ctx, ref.ID, rec.Dir, message, func() error {
			if !a.reviewFeedbackCurrent(ctx) {
				return errors.New("应用正在退出，反馈未发送")
			}
			changed, err := a.transitionReviewFeedback(item, "queued", "dispatching", "正在发送，尚未确认接收", "")
			if err != nil {
				return err
			}
			if !changed {
				return errors.New("反馈状态已变化，未重复发送")
			}
			attempted = true
			return nil
		})
		if !attempted {
			if sendErr != nil {
				a.updateReviewFeedbackWaiting(item, sendErr.Error())
			}
			continue
		}
		stage, note := "accepted", "原会话已接收；处理结果请查看原会话"
		if sendErr != nil || receipt.TurnID == "" {
			stage, note = "unknown", "接收结果未知，已停止自动重发；请查看原会话"
		}
		if changed, err := a.transitionReviewFeedback(item, "dispatching", stage, note, receipt.TurnID); err != nil {
			a.log("反馈回执保存失败，保留发送中状态并禁止自动重试: " + err.Error())
		} else if changed && stage == "accepted" {
			a.emitReviewReturn(a.currentEvents(), item.ReviewID, "feedback:"+item.ID)
		}
	}
}

func (a *App) updateReviewFeedbackWaiting(item state.ReviewFeedback, message string) {
	if len(message) > 2048 {
		message = "原会话尚不可接收，反馈保留待发送"
	}
	if item.Message != message {
		_, _ = a.transitionReviewFeedback(item, "queued", "queued", message, "")
	}
}
