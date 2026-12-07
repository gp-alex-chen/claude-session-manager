package state

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
)

type FileTask struct {
	ID          string `json:"id"`
	ReviewID    string `json:"reviewId,omitempty"`
	Target      string `json:"target"`
	Name        string `json:"name"`
	Dir         string `json:"dir"`
	Path        string `json:"path"`
	Hash        string `json:"hash"`
	Size        int64  `json:"size"`
	Instruction string `json:"instruction"`
	Text        string `json:"text"`
	Stage       string `json:"stage"`
	Message     string `json:"message"`
	TurnID      string `json:"turnId,omitempty"`
	Receipt     string `json:"receipt,omitempty"`
	CreatedAt   string `json:"createdAt"`
}

func (s *Store) fileTasksLocked() ([]FileTask, error) {
	items := []FileTask{}
	_, err := loadJSON(filepath.Join(s.dir, "file-tasks.json"), &items)
	return items, err
}
func (s *Store) FileTasks() ([]FileTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.fileTasksLocked()
}
func (s *Store) mutateFileTasks(fn func(*[]FileTask) (bool, error)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.withDocumentLock(".file-tasks.lock", func() error {
		items, err := s.fileTasksLocked()
		if err != nil {
			return err
		}
		changed, err := fn(&items)
		if err != nil || !changed {
			return err
		}
		data, err := json.Marshal(items)
		if err != nil {
			return err
		}
		return atomicWrite(filepath.Join(s.dir, "file-tasks.json"), data)
	})
}
func (s *Store) PutFileTask(item FileTask) error {
	if !reviewID.MatchString(item.ID) || item.Target == "" || item.Path == "" || item.Hash == "" || strings.TrimSpace(item.Text) == "" || len(item.Text) > 8<<10 || item.Stage != "prepared" {
		return errors.New("文件任务记录无效")
	}
	return s.mutateFileTasks(func(items *[]FileTask) (bool, error) {
		for _, old := range *items {
			if old.ID == item.ID {
				if old != item {
					return false, errors.New("任务标识已使用")
				}
				return false, nil
			}
		}
		*items = append(*items, item)
		return true, nil
	})
}
func (s *Store) TransitionFileTask(id, from, to, message, turnID, receipt string) (bool, error) {
	allowed := map[string]map[string]bool{"prepared": {"dispatching": true, "canceled": true}, "dispatching": {"accepted": true, "submitted": true, "unknown": true}, "submitted": {"accepted": true}}
	if !allowed[from][to] {
		return false, errors.New("文件任务阶段变化无效")
	}
	changed := false
	err := s.mutateFileTasks(func(items *[]FileTask) (bool, error) {
		for i := range *items {
			item := &(*items)[i]
			if item.ID == id && item.Stage == from {
				item.Stage, item.Message, item.TurnID, item.Receipt = to, message, turnID, receipt
				changed = true
				return true, nil
			}
		}
		return false, nil
	})
	return changed, err
}
func (s *Store) WithFileTaskDispatch(fn func() error) error {
	return s.withDocumentLock(".file-task-dispatch.lock", fn)
}
func (s *Store) RecoverFileTasks() error {
	return s.WithFileTaskDispatch(func() error {
		return s.mutateFileTasks(func(items *[]FileTask) (bool, error) {
			changed := false
			for i := range *items {
				if (*items)[i].Stage == "dispatching" {
					(*items)[i].Stage = "unknown"
					(*items)[i].Message = "上次发送结果未知，未自动重发；请查看目标会话"
					changed = true
				}
			}
			return changed, nil
		})
	})
}
