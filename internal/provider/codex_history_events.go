package provider

import (
	"context"
	"encoding/json"
	"io"
	"time"
)

// SetHistoryChanged installs the catalog callback before the provider is used.
func (p *CodexLive) SetHistoryChanged(changed func()) {
	p.historyChanged = changed
}

func (p *CodexLive) notifyHistoryChanged() {
	p.invalidateHistory()
	if p.historyChanged != nil {
		p.historyChanged()
	}
}

// Watch this app-server generation. A later history query or terminal launch
// can start a new process if this one exits.
func (p *CodexLive) watchSharedHistory(ctx context.Context, instance *sharedCodexInstance) {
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

	rpc := newRPCSession(ctx, conn)
	handshake, finishHandshake := context.WithTimeout(ctx, 15*time.Second)
	endOnTimeout := context.AfterFunc(handshake, func() { _ = conn.Close() })
	var result map[string]any
	err := rpc.callContext(handshake, "initialize", map[string]any{
		"clientInfo": map[string]string{"name": "theone_history_observer", "version": "1"},
	}, &result)
	if err == nil {
		_, err = conn.Write([]byte("{\"method\":\"initialized\"}\n"))
	}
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
		case read, ok := <-rpc.reads:
			if !ok {
				return io.EOF
			}
			if read.err != nil {
				return read.err
			}
			if ctx.Err() == nil && isCodexHistoryEvent(read.msg) {
				changed()
			}
		}
	}
}

func isCodexHistoryEvent(msg rpcMessage) bool {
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
		return validateRef(SessionRef{Provider: Codex, ID: params.Thread.ID}) == nil
	case "thread/name/updated", "thread/archived", "thread/unarchived", "thread/deleted":
		var params struct{ ThreadID string }
		return json.Unmarshal(msg.Params, &params) == nil && validateRef(SessionRef{Provider: Codex, ID: params.ThreadID}) == nil
	default:
		return false
	}
}
