package codex

import (
	"context"
	"encoding/json"
	"io"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/rpc"
)

// SetHistoryChanged installs the catalog callback before the provider is used.
func (p *Live) SetHistoryChanged(changed func()) {
	p.historyChanged = changed
}

func (p *Live) notifyHistoryChanged() {
	p.invalidateHistory()
	p.emit(provider.Event{Kind: provider.EventHistoryChanged})
	if p.historyChanged != nil {
		p.historyChanged()
	}
}

// Watch this app-server generation. A later history query or terminal launch
// can start a new process if this one exits.
func (p *Live) watchSharedHistory(ctx context.Context, instance *sharedCodexInstance) {
	backoff := time.Second
	for ctx.Err() == nil && instance.alive() {
		dialCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		conn, err := instance.connect(dialCtx)
		cancel()
		if err == nil {
			_ = readCodexHistoryEvents(ctx, conn, p.notifyHistoryChanged)
		}

		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-instance.done:
			timer.Stop()
			return
		case <-timer.C:
		}
		backoff = min(10*time.Second, 2*backoff)
	}
}

func readCodexHistoryEvents(parent context.Context, conn io.ReadWriteCloser, changed func()) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	defer conn.Close()
	stopClosing := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stopClosing()

	rpc := rpc.NewSession(ctx, conn, rpc.SessionOptions{Protocol: "Codex"})
	handshake, finishHandshake := context.WithTimeout(ctx, 15*time.Second)
	endOnTimeout := context.AfterFunc(handshake, func() { _ = conn.Close() })
	err := initializeCodexRPC(handshake, conn, rpc, "theone_history_observer")
	endOnTimeout()
	if err == nil {
		err = handshake.Err()
	}
	finishHandshake()
	if err != nil {
		return err
	}

	if err := ctx.Err(); err != nil {
		return err
	}
	// Reconcile the gap before the connection began receiving notifications.
	changed()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case read, ok := <-rpc.Reads():
			if !ok {
				return io.EOF
			}
			if read.Err != nil {
				return read.Err
			}
			if ctx.Err() == nil && isCodexHistoryEvent(read.Message) {
				changed()
			}
		}
	}
}

func isCodexHistoryEvent(msg rpc.Message) bool {
	if msg.ID != nil {
		return false
	}
	switch msg.Method {
	case "thread/started":
		var params struct {
			Thread struct {
				ID             string
				Ephemeral      bool
				ParentThreadID *string
			}
		}
		if json.Unmarshal(msg.Params, &params) != nil || params.Thread.Ephemeral || params.Thread.ParentThreadID != nil {
			return false
		}
		return provider.ValidateRef(provider.SessionRef{Provider: provider.Codex, ID: params.Thread.ID}) == nil
	case "thread/name/updated", "thread/archived", "thread/unarchived", "thread/deleted":
		var params struct{ ThreadID string }
		return json.Unmarshal(msg.Params, &params) == nil && provider.ValidateRef(provider.SessionRef{Provider: provider.Codex, ID: params.ThreadID}) == nil
	default:
		return false
	}
}
