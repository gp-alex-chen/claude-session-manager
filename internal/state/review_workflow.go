package state

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

type ReviewReport struct {
	ID        string `json:"id"`
	ReviewID  string `json:"reviewId"`
	Body      string `json:"body"`
	Source    string `json:"source"`
	SourceID  string `json:"sourceId,omitempty"`
	Hash      string `json:"hash"`
	CreatedAt string `json:"createdAt"`
}

type ReviewFeedback struct {
	ID               string `json:"id"`
	ReviewID         string `json:"reviewId"`
	ReportID         string `json:"reportId"`
	ParentID         string `json:"parentId"`
	Body             string `json:"body"`
	Instruction      string `json:"instruction"`
	Stage            string `json:"stage"`
	Message          string `json:"message"`
	TurnID           string `json:"turnId,omitempty"`
	CreatedAt        string `json:"createdAt"`
	RestoreAttempted bool   `json:"restoreAttempted,omitempty"`
}

func ReviewTextHash(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

func validReviewText(text string, limit int) bool {
	return strings.TrimSpace(text) != "" && len(text) <= limit && utf8.ValidString(text) && !strings.ContainsRune(text, 0)
}

func reviewExists(doc *ReviewState, id string) bool {
	for _, rec := range doc.Sessions {
		if rec.ID == id {
			return true
		}
	}
	return false
}

func selectReviewReport(doc *ReviewState, reviewID, reportID string) {
	for i := range doc.Sessions {
		if doc.Sessions[i].ID == reviewID {
			doc.Sessions[i].ReportID = reportID
		}
	}
}

func cancelQueuedReviewFeedback(doc *ReviewState, reviewID string) {
	for i := range doc.Feedback {
		if doc.Feedback[i].ReviewID == reviewID && doc.Feedback[i].Stage == "queued" {
			doc.Feedback[i].Stage = "canceled"
			doc.Feedback[i].Message = "审核会话已移除，反馈未发送"
		}
	}
}

// Reports are immutable snapshots. Re-reading identical native output reuses
// the existing version; an edited feedback body never rewrites this report.
func (s *Store) PutReviewReport(report ReviewReport) (ReviewReport, error) {
	report, _, err := s.putReviewReport(report, nil)
	return report, err
}

// PublishReviewReport is the automatic, version-confirmed delivery boundary.
// Unlike deliberate manual selection it never reselects a historical report.
// Recheck the relationship and deletion state inside the same document lease
// that deduplicates the report and commits the new version.
func (s *Store) PublishReviewReport(expected ReviewSession, report ReviewReport) (ReviewReport, bool, error) {
	return s.putReviewReport(report, &expected)
}

func (s *Store) putReviewReport(report ReviewReport, expected *ReviewSession) (ReviewReport, bool, error) {
	if !reviewID.MatchString(report.ID) || !validReviewText(report.Body, 64<<10) || len(report.SourceID) > 512 || len(report.Source) > 80 {
		return ReviewReport{}, false, errors.New("审核报告为空、过长或格式无效（最多64 KiB）")
	}
	report.Hash = ReviewTextHash(report.Body)
	added := false
	err := mutateJSONDocument(s, ".reviews.lock", "reviews.json", s.reviewsLocked, func(doc *ReviewState) (bool, error) {
		if expected != nil {
			matched := false
			for _, rec := range doc.Sessions {
				// Publication belongs to the durable review, not its changing
				// native runtime/status projection (ChildID can bind later).
				matched = matched || rec.ID == report.ReviewID && rec.ID == expected.ID && rec.ParentID == expected.ParentID &&
					rec.RuntimeToken == expected.RuntimeToken && rec.Provider == expected.Provider && rec.Dir == expected.Dir &&
					rec.ReportPath == expected.ReportPath
			}
			for _, op := range doc.Deletions {
				if op.ReviewID == report.ReviewID {
					report = ReviewReport{}
					return false, nil
				}
			}
			if !matched {
				report = ReviewReport{}
				return false, nil
			}
		}
		if !reviewExists(doc, report.ReviewID) {
			return false, errors.New("审核会话不存在")
		}
		versions := 0
		for _, old := range doc.Reports {
			if old.ReviewID == report.ReviewID {
				versions++
				if old.Hash == report.Hash && (expected != nil || old.SourceID == report.SourceID) {
					report = old
					if expected != nil {
						return false, nil
					}
					selectReviewReport(doc, report.ReviewID, report.ID)
					return true, nil
				}
			}
			if old.ID == report.ID {
				return false, errors.New("报告标识已存在，不能覆盖历史版本")
			}
		}
		if versions >= 50 {
			return false, errors.New("每个审核最多保存50版报告")
		}
		doc.Reports = append(doc.Reports, report)
		selectReviewReport(doc, report.ReviewID, report.ID)
		added = true
		return true, nil
	})
	return report, added && err == nil, err
}

// Queueing is an explicit user action. Identical confirmation requests are
// idempotent even after a lost response or a dialog being reopened.
func (s *Store) QueueReviewFeedback(feedback ReviewFeedback) (ReviewFeedback, error) {
	if !reviewID.MatchString(feedback.ID) || !validReviewText(feedback.Body, 64<<10) || !validReviewText(feedback.Instruction, 4<<10) {
		return ReviewFeedback{}, errors.New("反馈内容或处理要求无效")
	}
	err := s.mutateReviews(func(doc *ReviewState) error {
		parent := ""
		for _, rec := range doc.Sessions {
			if rec.ID == feedback.ReviewID {
				parent = rec.ParentID
			}
		}
		if parent == "" {
			return errors.New("审核会话不存在")
		}
		for _, op := range doc.Deletions {
			if op.ReviewID == feedback.ReviewID {
				return errors.New("该审核正在删除或待核验")
			}
		}
		found := false
		for _, report := range doc.Reports {
			if report.ID == feedback.ReportID && report.ReviewID == feedback.ReviewID {
				found = true
			}
		}
		if !found {
			return errors.New("报告版本不存在，请重新打开反馈面板")
		}
		for _, old := range doc.Feedback {
			if old.ReviewID == feedback.ReviewID && old.ReportID == feedback.ReportID && old.Body == feedback.Body && old.Instruction == feedback.Instruction && old.Stage != "canceled" {
				feedback = old
				return nil
			}
			if old.ID == feedback.ID {
				return errors.New("反馈标识已使用，不能改变已确认内容")
			}
		}
		feedback.ParentID = parent
		feedback.Stage = "queued"
		feedback.Message = "等待原会话接收"
		feedback.TurnID = ""
		doc.Feedback = append(doc.Feedback, feedback)
		return nil
	})
	return feedback, err
}

// Transition checks the previous phase on disk under the cross-process lock.
// A dispatching request may never return to the automatic retry queue.
func (s *Store) TransitionReviewFeedback(id, from, to, message, turnID string) (bool, error) {
	allowed := map[string]map[string]bool{
		"queued":      {"queued": true, "dispatching": true, "canceled": true},
		"dispatching": {"accepted": true, "unknown": true},
	}
	if !allowed[from][to] || len(message) > 2048 || len(turnID) > 512 {
		return false, errors.New("无效的反馈状态变更")
	}
	changed := false
	err := s.mutateReviews(func(doc *ReviewState) error {
		for i := range doc.Feedback {
			item := &doc.Feedback[i]
			if item.ID == id && item.Stage == from {
				if to == "dispatching" {
					relationValid, reportValid := false, false
					for _, rec := range doc.Sessions {
						relationValid = relationValid || rec.ID == item.ReviewID && rec.ParentID == item.ParentID
					}
					for _, report := range doc.Reports {
						reportValid = reportValid || report.ID == item.ReportID && report.ReviewID == item.ReviewID
					}
					if !relationValid || !reportValid {
						return errors.New("审核关系或报告版本已变化，反馈未发送")
					}
					for _, op := range doc.Deletions {
						if op.ReviewID == item.ReviewID {
							return errors.New("审核删除待核验，反馈未发送")
						}
					}
				}
				item.Stage, item.Message, item.TurnID = to, message, turnID
				changed = true
				return nil
			}
		}
		return nil
	})
	return changed, err
}

func (s *Store) RecoverReviewFeedback() error {
	return s.WithReviewDispatchLock(func() error {
		return s.mutateReviews(func(doc *ReviewState) error {
			for i := range doc.Feedback {
				item := &doc.Feedback[i]
				if item.Stage == "dispatching" {
					item.Stage = "unknown"
					item.Message = "上次发送的接收结果未知，已停止自动重发；请先查看原会话"
				}
			}
			return nil
		})
	})
}

// The lease covers both native dispatch and recovery, across application
// instances. Recovery cannot label another instance's live send unknown.
func (s *Store) WithReviewDispatchLock(fn func() error) error {
	return s.withDocumentLock(".review-dispatch.lock", fn)
}

func (s *Store) ClaimReviewRestore(id string) (bool, error) {
	claimed := false
	err := s.mutateReviews(func(doc *ReviewState) error {
		for i := range doc.Feedback {
			item := &doc.Feedback[i]
			if item.ID == id && item.Stage == "queued" && !item.RestoreAttempted {
				item.RestoreAttempted = true
				claimed = true
			}
		}
		return nil
	})
	return claimed, err
}

// Only application-owned material names are exposed. Callers cannot supply
// arbitrary paths or cause a report request to overwrite project files.
func (s *Store) ReviewMaterialPath(id, kind string) (string, error) {
	if !reviewID.MatchString(id) || (kind != "report" && kind != "feedback") {
		return "", errors.New("审核材料标识无效")
	}
	return filepath.Join(s.dir, "review-materials", id, kind+".md"), nil
}

func (s *Store) WriteReviewMaterial(id, kind, body string) (string, error) {
	path, err := s.ReviewMaterialPath(id, kind)
	if err != nil {
		return "", err
	}
	if !validReviewText(body, 72<<10) {
		return "", errors.New("审核材料为空或过长")
	}
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return "", err
	}
	if err = atomicWrite(path, []byte(body)); err != nil {
		return "", err
	}
	return path, nil
}
