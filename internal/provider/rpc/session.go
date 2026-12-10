package rpc

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
)

type Message struct {
	ID     *int            `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Message string `json:"message"`
	} `json:"error"`
}
type Read struct {
	Message Message
	Err     error
}
type Session struct {
	ctx      context.Context
	conn     io.ReadWriteCloser
	reads    <-chan Read
	nextID   int
	protocol string
	jsonRPC  bool
}

// SessionOptions select wire version and diagnostic name. Metadata-only
// readers discard notifications even when no request is in flight.
type SessionOptions struct {
	Protocol          string
	JSONRPC           bool
	DropNotifications bool
}

// NewSession starts one reader. The owner serializes Call, CallContext and
// consuming Reads; cancel the lifetime context and close the transport to
// retire it. A CallContext cancellation does not own the transport.
func NewSession(ctx context.Context, conn io.ReadWriteCloser, options SessionOptions) *Session {
	reads := make(chan Read)
	go func() {
		defer close(reads)
		sc := bufio.NewScanner(conn)
		sc.Buffer(make([]byte, 8192), 16<<20)
		for sc.Scan() {
			var msg Message
			err := json.Unmarshal(sc.Bytes(), &msg)
			if err == nil && options.DropNotifications && msg.ID == nil {
				continue
			}
			select {
			case reads <- Read{msg, err}:
			case <-ctx.Done():
				return
			}
			if err != nil {
				return
			}
		}
		err := sc.Err()
		if err == nil {
			err = io.EOF
		}
		select {
		case reads <- Read{Err: err}:
		case <-ctx.Done():
		}
	}()
	return &Session{ctx: ctx, conn: conn, reads: reads, protocol: options.Protocol, jsonRPC: options.JSONRPC}
}

func (r *Session) Call(method string, params any, result any) error {
	return r.CallContext(r.ctx, method, params, result)
}

func (r *Session) CallContext(ctx context.Context, method string, params any, result any) error {
	protocol := r.protocol
	if protocol == "" {
		protocol = "JSON-RPC"
	}
	r.nextID++
	id := r.nextID
	message := map[string]any{"id": id, "method": method, "params": params}
	if r.jsonRPC {
		message["jsonrpc"] = "2.0"
	}
	request, err := json.Marshal(message)
	if err != nil {
		return err
	}
	if _, err = r.conn.Write(append(request, '\n')); err != nil {
		return err
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case read, ok := <-r.reads:
			if !ok {
				return io.EOF
			}
			if read.Err != nil {
				return fmt.Errorf("%s protocol: %w", protocol, read.Err)
			}
			m := read.Message
			if m.ID == nil {
				continue
			}
			if m.Method != "" {
				return fmt.Errorf("unexpected %s server request during metadata operation", protocol)
			}
			if *m.ID != id {
				return fmt.Errorf("unexpected %s response ID", protocol)
			}
			if m.Error != nil {
				return fmt.Errorf("%s %s: %s", protocol, method, m.Error.Message)
			}
			if len(m.Result) == 0 || string(m.Result) == "null" {
				return fmt.Errorf("missing %s result", protocol)
			}
			return json.Unmarshal(m.Result, result)
		}
	}
}

// Reads exposes the stream for observers, without permitting a second reader.
// Never consume it concurrently with Call or CallContext.
func (r *Session) Reads() <-chan Read { return r.reads }
