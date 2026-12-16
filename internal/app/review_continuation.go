package app

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

type ReviewContinuationRequest struct {
	ReviewID    string `json:"reviewId"`
	ParentID    string `json:"parentId"`
	Requirement string `json:"requirement"`
	Handoff     string `json:"handoff"`
}

type ReviewContinuation struct {
	TargetID string          `json:"targetId"`
	Provider string          `json:"provider"`
	Dir      string          `json:"dir"`
	File     InstructionFile `json:"file"`
	Body     string          `json:"body"`
}

func (a *App) reviewContinuationRecord(id string) (state.ReviewSession, error) {
	doc, err := a.store.Reviews()
	if err != nil {
		return state.ReviewSession{}, err
	}
	rec, err := findReviewSession(doc, id)
	if err != nil {
		return rec, err
	}
	ref, err := provider.DecodeKey(rec.ChildID)
	if err != nil || rec.ChildID == rec.ParentID || string(ref.Provider) != rec.Provider {
		return rec, errors.New("审核会话身份尚未确认，暂不可复用")
	}
	switch ref.Provider {
	case provider.Claude, provider.Codex, provider.Antigravity:
	default:
		return rec, errors.New("该 Agent 暂不支持继续审核")
	}
	return rec, reviewDeletionErrorForDoc(doc, rec.ChildID)
}

func (a *App) SaveReviewContinuationFile(req ReviewContinuationRequest) (ReviewContinuation, error) {
	rec, err := a.reviewContinuationRecord(req.ReviewID)
	if err != nil {
		return ReviewContinuation{}, err
	}
	if req.ParentID != rec.ParentID {
		return ReviewContinuation{}, errors.New("该审核会话未关联当前原会话")
	}
	if strings.TrimSpace(req.Requirement) == "" || len(req.Requirement) > 16<<10 || !utf8.ValidString(req.Requirement) || strings.ContainsRune(req.Requirement, 0) {
		return ReviewContinuation{}, errors.New("本轮审核要求为空、过长或格式无效（最多 16 KiB）")
	}
	if len(req.Handoff) > 8<<10 || !utf8.ValidString(req.Handoff) || strings.ContainsRune(req.Handoff, 0) {
		return ReviewContinuation{}, errors.New("交付说明过长或格式无效（最多 8 KiB）")
	}
	reportPath, err := a.reviewReportPath(rec)
	if err != nil {
		return ReviewContinuation{}, err
	}
	body := fmt.Sprintf("# 继续已有审核\n\n请结合本会话的历史审核记录复核本轮成果。\n原会话：%s\n原会话 ID：%s\n工作目录：%s\n\n## 本轮审核要求\n\n%s\n",
		rec.ParentName, rec.ParentID, rec.Dir, req.Requirement)
	if strings.TrimSpace(req.Handoff) != "" {
		body += "\n## 本轮交付说明与文件\n\n" + req.Handoff + "\n"
	}
	body += "\n## 审核报告\n\n完成后给出本轮结论，并将完整的 UTF-8 Markdown 报告保存到已有的报告位置：\n" + reportPath + "\n"
	body += reviewPublicationInstruction(rec, reportPath) + "\n"
	hash := state.ReviewTextHash(body)
	path, err := reviewfs.Write(rec.Dir, rec.ID, "continue-"+shortMaterialHash(hash)+".md", body)
	if err != nil {
		return ReviewContinuation{}, err
	}
	if rec.ReportPath == "" {
		// Older reports live under the application's state root. Prepare the
		// previously absent owned directory without replacing any materials.
		if dir, dirErr := a.openReviewReportDirectory(rec, true); dirErr == nil {
			dir.Close()
		}
	}
	a.signalReviewFeedback()
	return ReviewContinuation{
		TargetID: rec.ChildID, Provider: rec.Provider, Dir: rec.Dir,
		File: InstructionFile{Path: path, Hash: hash, Size: int64(len(body))}, Body: body,
	}, nil
}

func (a *App) checkReviewContinuationFile(reviewID, target, dir string, file InstructionFile) error {
	rec, err := a.reviewContinuationRecord(reviewID)
	if err != nil {
		return err
	}
	if rec.ChildID != target || !strings.EqualFold(filepath.Clean(rec.Dir), filepath.Clean(dir)) {
		return errors.New("复审目标或工作目录已变化，请重新确认")
	}
	shortPath, err := reviewfs.Path(rec.Dir, rec.ID, "continue-"+shortMaterialHash(file.Hash)+".md")
	if err != nil {
		return err
	}
	fullPath, err := reviewfs.Path(rec.Dir, rec.ID, "continue-"+file.Hash+".md")
	if err != nil {
		return err
	}
	cleaned := filepath.Clean(file.Path)
	if !strings.EqualFold(shortPath, cleaned) && !strings.EqualFold(fullPath, cleaned) {
		return errors.New("复审材料与所选审核会话不匹配")
	}
	return nil
}
