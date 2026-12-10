package app

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

type ReviewDeleteInfo struct {
	ReviewID     string `json:"reviewId"`
	ID           string `json:"id"`
	Name         string `json:"name"`
	Dir          string `json:"dir"`
	Provider     string `json:"provider"`
	Supported    bool   `json:"supported"`
	Instructions string `json:"instructions"`
	Running      bool   `json:"running"`
	Exists       bool   `json:"exists"`
	Pending      bool   `json:"pending"`
}
type ReviewDeleteResult struct {
	Stage   string `json:"stage"`
	Message string `json:"message"`
}

func (a *App) reviewDeleteTarget(doc state.ReviewState, id string) (state.ReviewSession, provider.SessionRef, provider.NativeDeletionProvider, error) {
	rec, err := findReviewSession(doc, id)
	if err != nil {
		return state.ReviewSession{}, provider.SessionRef{}, nil, errors.New("该审核记录已不存在")
	}
	ref, err := provider.DecodeKey(rec.ChildID)
	if err != nil || rec.ChildID == "" || string(ref.Provider) != rec.Provider {
		return rec, ref, nil, errors.New("原生审核会话身份尚未保存，请先关闭临时终端并等待原生历史")
	}
	p, err := a.providers.Lookup(ref.Provider)
	if err != nil {
		return rec, ref, nil, err
	}
	source, ok := p.(provider.NativeDeletionProvider)
	if !ok {
		return rec, ref, nil, errors.New("该 Agent 未提供原生删除能力")
	}
	return rec, ref, source, nil
}
func (a *App) reviewTargetRunning(rec state.ReviewSession) bool {
	if a.terms.IsRunning(rec.RuntimeToken) || a.terms.IsRunning(rec.ChildID) {
		return true
	}
	for _, id := range a.terms.OpenIDs() {
		if id == rec.ChildID {
			return true
		}
	}
	a.launch.agentMu.Lock()
	defer a.launch.agentMu.Unlock()
	for _, key := range []string{rec.RuntimeToken, rec.ChildID} {
		if pending := a.launch.pending[key]; pending != nil && pending.ctx.Err() == nil {
			return true
		}
	}
	return false
}
func (a *App) GetReviewDeleteInfo(id string) (ReviewDeleteInfo, error) {
	doc, err := a.store.Reviews()
	if err != nil {
		return ReviewDeleteInfo{}, err
	}
	rec, ref, source, err := a.reviewDeleteTarget(doc, id)
	if err != nil {
		return ReviewDeleteInfo{}, err
	}
	ctx, cancel := context.WithTimeout(a.runtimeContext(), 25*time.Second)
	defer cancel()
	capability, err := source.NativeDeleteCapability(ctx)
	if err != nil {
		return ReviewDeleteInfo{}, err
	}
	row, exists, err := source.FindNativeSessionForDelete(ctx, ref.ID)
	if err != nil {
		return ReviewDeleteInfo{}, err
	}
	if exists && !strings.EqualFold(filepath.Clean(row.Dir), filepath.Clean(rec.Dir)) {
		return ReviewDeleteInfo{}, errors.New("原生目录与审核记录不一致，已停止删除操作")
	}
	info := ReviewDeleteInfo{ReviewID: id, ID: rec.ChildID, Name: row.Name, Dir: rec.Dir, Provider: rec.Provider, Supported: capability.Supported, Instructions: capability.Instructions, Running: a.reviewTargetRunning(rec), Exists: exists}
	if info.Name == "" {
		info.Name = "审核 · " + rec.ParentName
	}
	for _, op := range doc.Deletions {
		if op.ReviewID == id {
			info.Pending = true
		}
	}
	return info, nil
}
func (a *App) registerReviewDeletion(rec state.ReviewSession, autoClose bool) error {
	a.launch.mu.Lock()
	defer a.launch.mu.Unlock()
	a.lifecycle.mu.Lock()
	stopping := a.lifecycle.stopping
	a.lifecycle.mu.Unlock()
	if stopping {
		return errors.New("应用正在退出")
	}
	if !autoClose && a.reviewTargetRunning(rec) {
		return errors.New("终端仍在运行，核验操作不会自动关闭终端")
	}
	if err := a.store.BeginReviewDeletion(rec.ID, rec.ChildID); err != nil {
		return err
	}
	a.revokeSessionRestore(rec.ChildID)
	return a.store.ForgetOpenSession(rec.ChildID)
}
func (a *App) DeleteNativeReview(id string) (ReviewDeleteResult, error) {
	if !a.review.deleteMu.TryLock() {
		return ReviewDeleteResult{Stage: "busy"}, errors.New("已有审核删除或核验正在执行")
	}
	defer a.review.deleteMu.Unlock()
	doc, err := a.store.Reviews()
	if err != nil {
		return ReviewDeleteResult{}, err
	}
	rec, ref, source, err := a.reviewDeleteTarget(doc, id)
	if err != nil {
		return ReviewDeleteResult{}, err
	}
	ctx, cancel := context.WithTimeout(a.runtimeContext(), 45*time.Second)
	defer cancel()
	capability, err := source.NativeDeleteCapability(ctx)
	if err != nil {
		return ReviewDeleteResult{}, err
	}
	if !capability.Supported {
		return ReviewDeleteResult{Stage: "unsupported", Message: capability.Instructions}, nil
	}
	row, exists, err := source.FindNativeSessionForDelete(ctx, ref.ID)
	if err != nil {
		return ReviewDeleteResult{}, err
	}
	if exists && !strings.EqualFold(filepath.Clean(row.Dir), filepath.Clean(rec.Dir)) {
		return ReviewDeleteResult{}, errors.New("原生目录与审核记录不一致，未执行删除")
	}
	if err = a.registerReviewDeletion(rec, true); err != nil {
		return ReviewDeleteResult{}, err
	}
	if err = a.closeReviewTerminals(ctx, rec, ref); err != nil {
		var retry *reviewCloseRetryError
		if errors.As(err, &retry) {
			if saveErr := a.store.CancelReviewDeletion(rec.ID); saveErr == nil {
				return ReviewDeleteResult{Stage: "close_retry", Message: "终端暂时无法自动关闭，尚未执行原生删除；可刷新状态后重新确认：" + err.Error()}, nil
			}
		}
		return ReviewDeleteResult{Stage: "close_pending", Message: "审核终端关闭未完成，尚未发起原生删除：" + err.Error()}, nil
	}
	// Closing may flush native history. Revalidate the exact persisted identity
	// and directory after cleanup instead of acting on the pre-close snapshot.
	row, exists, err = source.FindNativeSessionForDelete(ctx, ref.ID)
	if err != nil || (exists && !strings.EqualFold(filepath.Clean(row.Dir), filepath.Clean(rec.Dir))) {
		return ReviewDeleteResult{Stage: "unknown", Message: "关闭后无法确认原生目标与目录，尚未发起原生删除"}, nil
	}
	if exists {
		if err = source.DeleteNativeSession(ctx, ref.ID, rec.Dir); err != nil {
			return ReviewDeleteResult{Stage: "unknown", Message: "原生删除结果待核验，不会自动重复删除：" + err.Error()}, nil
		}
	}
	return a.verifyReviewDeletionLocked(ctx, rec, ref, source)
}
func (a *App) CheckReviewDeletion(id string) (ReviewDeleteResult, error) {
	if !a.review.deleteMu.TryLock() {
		return ReviewDeleteResult{Stage: "busy"}, errors.New("已有审核删除或核验正在执行")
	}
	defer a.review.deleteMu.Unlock()
	if result, blocked := a.reviewCloseStatus(id); blocked {
		return result, nil
	}
	doc, err := a.store.Reviews()
	if err != nil {
		return ReviewDeleteResult{}, err
	}
	rec, ref, source, err := a.reviewDeleteTarget(doc, id)
	if err != nil {
		return ReviewDeleteResult{}, err
	}
	if a.reviewTargetRunning(rec) {
		return ReviewDeleteResult{}, errors.New("终端仍在运行，核验操作不会自动关闭终端")
	}
	pending := false
	for _, op := range doc.Deletions {
		if op.ReviewID == id {
			pending = true
		}
	}
	if !pending {
		if err = a.registerReviewDeletion(rec, false); err != nil {
			return ReviewDeleteResult{}, err
		}
	}
	ctx, cancel := context.WithTimeout(a.runtimeContext(), 25*time.Second)
	defer cancel()
	return a.verifyReviewDeletionLocked(ctx, rec, ref, source)
}
func (a *App) verifyReviewDeletionLocked(ctx context.Context, rec state.ReviewSession, ref provider.SessionRef, source provider.NativeDeletionProvider) (ReviewDeleteResult, error) {
	_, exists, err := source.FindNativeSessionForDelete(ctx, ref.ID)
	if err != nil {
		return ReviewDeleteResult{Stage: "unknown", Message: "删除结果暂时无法核验；保留审核记录，不会自动重发删除：" + err.Error()}, nil
	}
	if exists {
		a.revokeSessionRestore(rec.ChildID)
		if err = a.store.ForgetOpenSession(rec.ChildID); err != nil {
			return ReviewDeleteResult{Stage: "unknown", Message: "原生会话仍存在，打开引用清理待完成：" + err.Error()}, nil
		}
		if err = a.store.CancelReviewDeletion(rec.ID); err != nil {
			return ReviewDeleteResult{Stage: "unknown", Message: "原生会话仍存在，保存核验状态失败：" + err.Error()}, nil
		}
		return ReviewDeleteResult{Stage: "exists", Message: "原生会话仍存在，未报告删除成功。请确认所有相关终端已关闭后重试。"}, nil
	}
	if err = a.store.SetReviewDeletionPhase(rec.ID, "native_deleted"); err != nil {
		return ReviewDeleteResult{Stage: "cleanup_pending", Message: "原生会话已不存在，本地清理待完成：" + err.Error()}, nil
	}
	for _, finish := range []func() error{
		func() error { return a.store.ForgetSessionReferences(rec.ChildID) },
		func() error { return a.store.ForgetOpenSession(rec.ChildID) },
		func() error { return a.store.FinishReviewDeletion(rec.ID, rec.ChildID) },
	} {
		if err = finish(); err != nil {
			return ReviewDeleteResult{Stage: "cleanup_pending", Message: "原生已删除，本地清理待完成；重试仅核验与收尾：" + err.Error()}, nil
		}
	}
	return ReviewDeleteResult{Stage: "deleted", Message: "已核验原生会话不存在，并移除该审核记录"}, nil
}
func (a *App) reconcileReviewDeletions() {
	if !a.review.deleteMu.TryLock() {
		return
	}
	defer a.review.deleteMu.Unlock()
	doc, err := a.store.Reviews()
	if err != nil || len(doc.Deletions) == 0 {
		return
	}
	op := doc.Deletions[0]
	if _, blocked := a.reviewCloseStatus(op.ReviewID); blocked {
		return
	}
	rec, ref, source, err := a.reviewDeleteTarget(doc, op.ReviewID)
	if err != nil || a.reviewTargetRunning(rec) {
		return
	}
	ctx, cancel := context.WithTimeout(a.runtimeContext(), 5*time.Second)
	defer cancel()
	_, _ = a.verifyReviewDeletionLocked(ctx, rec, ref, source)
}
func (a *App) reviewDeletionError(key string) error {
	doc, err := a.store.Reviews()
	if err != nil {
		return fmt.Errorf("无法核对审核删除状态: %w", err)
	}
	return reviewDeletionErrorForDoc(doc, key)
}

func reviewDeletionErrorForDoc(doc state.ReviewState, key string) error {
	for _, op := range doc.Deletions {
		if op.TargetID == key {
			return errors.New("该会话的原生删除结果待核验，暂不允许恢复或打开")
		}
	}
	return nil
}
