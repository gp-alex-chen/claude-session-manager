package state

import (
	"encoding/json"
	"errors"
	"path/filepath"
)

type ReviewDeletion struct {
	ReviewID string `json:"reviewId"`
	TargetID string `json:"targetId"`
	Phase    string `json:"phase"`
}

func (s *Store) BeginReviewDeletion(id, target string) error {
	return s.mutateReviews(func(doc *ReviewState) error {
		for _, op := range doc.Deletions {
			if op.ReviewID == id || op.TargetID == target {
				return errors.New("此审核的删除结果待核验")
			}
		}
		for _, rec := range doc.Sessions {
			if rec.ID == id && rec.ChildID == target && target != "" {
				doc.Deletions = append(doc.Deletions, ReviewDeletion{ReviewID: id, TargetID: target, Phase: "pending"})
				return nil
			}
		}
		return errors.New("审核删除目标不一致")
	})
}
func (s *Store) SetReviewDeletionPhase(id, phase string) error {
	if phase != "native_deleted" {
		return errors.New("无效的删除阶段")
	}
	return s.mutateReviews(func(doc *ReviewState) error {
		for i, op := range doc.Deletions {
			if op.ReviewID == id {
				doc.Deletions[i].Phase = phase
				return nil
			}
		}
		return errors.New("删除记录不存在")
	})
}
func (s *Store) CancelReviewDeletion(id string) error {
	return s.mutateReviews(func(doc *ReviewState) error {
		out := doc.Deletions[:0]
		for _, op := range doc.Deletions {
			if op.ReviewID != id {
				out = append(out, op)
			}
		}
		doc.Deletions = out
		return nil
	})
}
func (s *Store) FinishReviewDeletion(id, target string) error {
	return s.mutateReviews(func(doc *ReviewState) error {
		verified := false
		for _, op := range doc.Deletions {
			if op.ReviewID == id && op.TargetID == target && op.Phase == "native_deleted" {
				verified = true
			}
		}
		if !verified {
			return errors.New("原生删除结果尚未核验")
		}
		records := doc.Sessions[:0]
		for _, rec := range doc.Sessions {
			if rec.ID != id {
				records = append(records, rec)
			}
		}
		doc.Sessions = records
		cancelQueuedReviewFeedback(doc, id)
		ops := doc.Deletions[:0]
		for _, op := range doc.Deletions {
			if op.ReviewID != id {
				ops = append(ops, op)
			}
		}
		doc.Deletions = ops
		return nil
	})
}
func (s *Store) ForgetSessionReferences(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.withDocumentLock(".favorites.lock", func() error {
		doc, err := s.loadLocked()
		if err != nil {
			return err
		}
		delete(doc.Aliases, id)
		filter := func(items []string) []string {
			out := items[:0]
			for _, v := range items {
				if v != id {
					out = append(out, v)
				}
			}
			return out
		}
		doc.Ids = filter(doc.Ids)
		doc.Hidden = filter(doc.Hidden)
		return s.saveLocked(doc)
	})
}
func (s *Store) ForgetOpenSession(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var doc struct {
		IDs []string `json:"ids"`
	}
	if _, err := loadJSON(s.openPath(), &doc); err != nil {
		return err
	}
	out := []string{}
	for _, v := range doc.IDs {
		if v != id {
			out = append(out, v)
		}
	}
	data, err := json.Marshal(map[string][]string{"ids": out})
	if err != nil {
		return err
	}
	return atomicWrite(filepath.Join(s.dir, "open-sessions.json"), data)
}
