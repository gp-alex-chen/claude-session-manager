package rpc

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"
)

type streamFixture struct {
	*strings.Reader
	writes bytes.Buffer
}

func (f *streamFixture) Write(data []byte) (int, error) { return f.writes.Write(data) }
func (*streamFixture) Close() error                     { return nil }

func TestSessionWireOptionsAndNotificationStream(t *testing.T) {
	for _, tc := range []SessionOptions{
		{Protocol: "Codex"},
		{Protocol: "Antigravity ACP", JSONRPC: true},
		{Protocol: "Antigravity ACP", JSONRPC: true, DropNotifications: true},
	} {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		f := &streamFixture{Reader: strings.NewReader("{\"id\":1,\"result\":{}}\n{\"method\":\"fixture/notice\"}\n{\"id\":2,\"result\":{}}\n")}
		session := NewSession(ctx, f, tc)
		var result any
		if err := session.Call("fixture/first", nil, &result); err != nil {
			cancel()
			t.Fatal(err)
		}
		select {
		case next := <-session.Reads():
			if next.Err != nil {
				cancel()
				t.Fatal(next.Err)
			}
			if tc.DropNotifications {
				if next.Message.ID == nil || *next.Message.ID != 2 {
					cancel()
					t.Fatal("metadata reader failed to drop the idle notification")
				}
			} else if next.Message.ID != nil || next.Message.Method != "fixture/notice" {
				cancel()
				t.Fatal("ordinary reader lost its notification")
			}
		case <-ctx.Done():
			cancel()
			t.Fatal(ctx.Err())
		}
		var req map[string]any
		err := json.Unmarshal(f.writes.Bytes(), &req)
		cancel()
		if err != nil || req["method"] != "fixture/first" || req["id"] != float64(1) {
			t.Fatal("invalid wire request", err)
		}
		version, present := req["jsonrpc"]
		if tc.JSONRPC != present || present && version != "2.0" {
			t.Fatal("changed wire protocol version", req)
		}
	}
}

func TestSessionRejectsWrongIDAndServerRequest(t *testing.T) {
	for _, tc := range []struct {
		reply, want string
	}{
		{`{"id":2,"result":{}}`, "unexpected Fixture response ID"},
		{`{"id":1,"method":"fixture/request"}`, "unexpected Fixture server request during metadata operation"},
		{`{"id":1,"result":null}`, "missing Fixture result"},
		{`{"id":1,"error":{"message":"denied"}}`, "Fixture fixture/read: denied"},
	} {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		f := &streamFixture{Reader: strings.NewReader(tc.reply + "\n")}
		session := NewSession(ctx, f, SessionOptions{Protocol: "Fixture", DropNotifications: true})
		var result any
		err := session.Call("fixture/read", nil, &result)
		cancel()
		if err == nil || err.Error() != tc.want {
			t.Fatalf("diagnostic=%v, want %s", err, tc.want)
		}
	}
}

var _ io.ReadWriteCloser = (*streamFixture)(nil)
