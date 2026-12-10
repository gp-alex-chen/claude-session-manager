package codex

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/rpc"
)

type rpcFixture struct {
	*strings.Reader
	requests []map[string]any
	closed   bool
}

func (f *rpcFixture) Write(p []byte) (int, error) {
	var m map[string]any
	if err := json.Unmarshal(p, &m); err != nil {
		return 0, err
	}
	f.requests = append(f.requests, m)
	return len(p), nil
}
func (f *rpcFixture) Close() error { f.closed = true; return nil }

func TestCodexHistoryHandshakePaginationAndMetadata(t *testing.T) {
	response := `{"id":1,"result":{}}
{"method":"thread/started","params":{}}
{"id":2,"result":{"data":[{"id":"01900000-0000-7000-8000-000000000001","cwd":"C:\\work","name":"Existing title","updatedAt":12}],"nextCursor":"page-2"}}
{"id":3,"result":{"data":[{"id":"01900000-0000-7000-8000-000000000002","cwd":"C:\\other","preview":"First prompt","updatedAt":13},{"id":"unsafe&command","cwd":"C:\\work"}],"nextCursor":null}}
`
	f := &rpcFixture{Reader: strings.NewReader(response)}
	c := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
	list, err := c.ListSessions(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 2 || list[0].Name != "Existing title" || list[1].Name != "First prompt" || list[0].Ref.Provider != provider.Codex {
		t.Fatalf("history: %#v", list)
	}
	var methods []string
	for _, m := range f.requests {
		methods = append(methods, m["method"].(string))
	}
	if !reflect.DeepEqual(methods, []string{"initialize", "initialized", "thread/list", "thread/list"}) {
		t.Fatalf("requests: %v", methods)
	}
	info := f.requests[0]["params"].(map[string]any)["clientInfo"].(map[string]any)
	if info["name"] != "claude_codex_session_manager" || info["version"] != "1" {
		t.Fatal("changed client identity", info)
	}
	if f.requests[3]["params"].(map[string]any)["cursor"] != "page-2" || !f.closed {
		t.Fatalf("cursor/close: %#v", f)
	}
	params := f.requests[2]["params"].(map[string]any)
	if !reflect.DeepEqual(params["sourceKinds"], []any{"cli", "vscode", "appServer"}) || !reflect.DeepEqual(params["modelProviders"], []any{}) {
		t.Fatalf("native remote/custom-model sessions excluded from history: %v", params)
	}
}

func TestCodexMetadataSessionDrainsIdleNotifications(t *testing.T) {
	conn, server := net.Pipe()
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	drained := make(chan struct{})
	serverDone := make(chan error, 1)
	go func() {
		defer server.Close()
		sc := bufio.NewScanner(server)
		if !sc.Scan() {
			serverDone <- io.ErrUnexpectedEOF
			return
		}
		if _, err := io.WriteString(server, "{\"id\":1,\"result\":{}}\n"); err != nil {
			serverDone <- err
			return
		}
		if !sc.Scan() {
			serverDone <- io.ErrUnexpectedEOF
			return
		}
		// Multiple messages must be drained even while the callback is not
		// making an RPC call (an unfiltered reader would block here).
		for i := 0; i < 3; i++ {
			if _, err := io.WriteString(server, "{\"method\":\"thread/started\"}\n"); err != nil {
				serverDone <- err
				return
			}
		}
		close(drained)
		if !sc.Scan() {
			serverDone <- io.ErrUnexpectedEOF
			return
		}
		_, err := io.WriteString(server, "{\"id\":2,\"result\":{}}\n")
		serverDone <- err
	}()
	c := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return conn, nil }}
	err := c.withSession(ctx, 5*time.Second, "fixture", true, func(ctx context.Context, r *rpc.Session) error {
		select {
		case <-drained:
		case <-ctx.Done():
			return ctx.Err()
		}
		var result map[string]any
		return r.Call("fixture/read", map[string]any{}, &result)
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := <-serverDone; err != nil {
		t.Fatal(err)
	}
}

func TestCodexHistoryRejectsProtocolFailureAndPartialHistory(t *testing.T) {
	for _, body := range []string{
		`not-json`,
		`{"id":1,"error":{"code":-32600,"message":"unsupported client"}}`,
		"{\"id\":1,\"result\":{}}\n{\"id\":2,\"error\":{\"message\":\"cannot list\"}}\n",
		"{\"id\":1,\"result\":{}}\n{\"id\":99,\"result\":{}}\n",
		"{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{}}\n",
		"{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{\"data\":null}}\n",
	} {
		f := &rpcFixture{Reader: strings.NewReader(body)}
		c := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
		if _, err := c.ListSessions(context.Background()); err == nil {
			t.Fatalf("accepted %q", body)
		}
		if !f.closed {
			t.Fatal("transport not closed")
		}
	}
}

type blockedRPC struct {
	reader  *io.PipeReader
	writer  *io.PipeWriter
	request chan struct{}
}

func (f *blockedRPC) Read(p []byte) (int, error) { return f.reader.Read(p) }
func (f *blockedRPC) Write(p []byte) (int, error) {
	f.request <- struct{}{}
	return len(p), nil
}
func (f *blockedRPC) Close() error {
	_ = f.writer.Close()
	return f.reader.Close()
}

func TestCodexHistoryCancellationClosesBlockedTransport(t *testing.T) {
	reader, writer := io.Pipe()
	f := &blockedRPC{reader: reader, writer: writer, request: make(chan struct{}, 1)}
	c := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := c.ListSessions(ctx); done <- err }()
	<-f.request
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation: %v", err)
	}
	if _, err := writer.Write([]byte("ignored")); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("transport remained open: %v", err)
	}
}

func TestCodexHistoryDoesNotAcceptRepeatedPaginationCursor(t *testing.T) {
	f := &rpcFixture{Reader: strings.NewReader("{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{\"data\":[],\"nextCursor\":\"same\"}}\n{\"id\":3,\"result\":{\"data\":[],\"nextCursor\":\"same\"}}\n")}
	c := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
	if _, err := c.ListSessions(context.Background()); err == nil {
		t.Fatal("accepted pagination loop")
	}
}

func TestCodexRPCFailedStartReturnsNoTransport(t *testing.T) {
	conn, err := openCodexRPCProcess(context.Background(), filepath.Join(t.TempDir(), "missing.exe"), nil)
	if err == nil || conn != nil {
		t.Fatal("failed start must not return a transport", err)
	}
}
