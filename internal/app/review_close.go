package app

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

type reviewCloseTask struct {
	done chan struct{}
	err  error // read only after done is closed
}

// Only this outcome proves all close work finished and native deletion was
// never attempted, so its journal can safely be canceled for explicit retry.
type reviewCloseRetryError struct{ error }

func (a *App) reviewCloseStatus(id string) (ReviewDeleteResult, bool) {
	value, exists := a.reviewCloseTasks.Load(id)
	if !exists {
		return ReviewDeleteResult{}, false
	}
	task := value.(*reviewCloseTask)
	select {
	case <-task.done:
		if task.err != nil {
			return ReviewDeleteResult{Stage: "close_pending", Message: "终端关闭失败，尚未发起原生删除：" + task.err.Error()}, true
		}
		a.reviewCloseTasks.Delete(id)
		return ReviewDeleteResult{}, false
	default:
		return ReviewDeleteResult{Stage: "close_pending", Message: "正在等待审核终端关闭，尚未发起原生删除"}, true
	}
}

func (a *App) closeReviewTerminals(ctx context.Context, rec state.ReviewSession, ref provider.SessionRef) error {
	a.launchMu.Lock()
	var tickets []func() error
	var preparations []<-chan struct{}
	var claimErr error
	a.agentLaunchMu.Lock()
	for token, pending := range a.agentLaunches {
		origin := token == rec.RuntimeToken && strings.HasPrefix(token, "new-"+rec.Provider+"-review-")
		if pending.targetID == rec.ChildID || (origin && pending.targetID == "") {
			pending.cancel()
			preparations = append(preparations, pending.done)
		} else if token == rec.RuntimeToken || token == rec.ChildID {
			claimErr = errors.New("该终端正在准备另一会话，已保留")
		}
	}
	a.agentLaunchMu.Unlock()
	p, lookupErr := a.providers.Lookup(ref.Provider)
	if lookupErr != nil {
		claimErr = lookupErr
	}
	for _, token := range a.terms.RuntimeTokens() {
		if token != rec.RuntimeToken && token != rec.ChildID && !a.terms.IsSession(token, rec.ChildID) {
			continue
		}
		finish, err := a.terms.ClaimCloseSession(token, func() bool {
			if ref.Provider == provider.Claude {
				return token == rec.ChildID || a.terms.IsSession(token, rec.ChildID)
			}
			source, ok := p.(provider.RuntimeCloseClaimer)
			return ok && source.ClaimRuntimeClose(token, ref.ID)
		})
		if err != nil {
			claimErr = fmt.Errorf("保留身份已变化的终端：%w", err)
			continue
		}
		if finish != nil {
			a.cancelPendingAdoption(token)
			a.revokeSessionRestore(token)
			tickets = append(tickets, finish)
		}
	}
	task := &reviewCloseTask{done: make(chan struct{})}
	a.reviewCloseTasks.Store(rec.ID, task)
	a.launchMu.Unlock()
	go func() {
		for _, finish := range tickets {
			if err := finish(); err != nil {
				task.err = err
			}
		}
		for _, done := range preparations {
			<-done
		}
		close(task.done)
	}()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-task.done:
		if task.err != nil {
			return task.err
		}
		a.reviewCloseTasks.Delete(rec.ID)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if claimErr != nil {
		return &reviewCloseRetryError{claimErr}
	}
	if a.reviewTargetRunning(rec) {
		return errors.New("目标终端仍在运行，已停止删除")
	}
	return nil
}
