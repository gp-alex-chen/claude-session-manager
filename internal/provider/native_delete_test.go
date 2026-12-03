package provider

import (
	"context"
	"fmt"
	"io"
	"reflect"
	"strings"
	"testing"
)

func TestNativeDeleteCodexVerificationIncludesArchivedAndUnfilteredNativeThreads(t *testing.T) {
	id := "01900000-0000-7000-8000-000000000001"
	var connections []*rpcFixture
	c := &CodexRPC{Open: func(context.Context) (io.ReadWriteCloser, error) {
		body := "{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{\"data\":[],\"nextCursor\":null}}\n"
		if len(connections) == 1 {
			body = fmt.Sprintf("{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{\"data\":[],\"nextCursor\":\"archived-page-2\"}}\n{\"id\":3,\"result\":{\"data\":[{\"id\":%q,\"cwd\":\"fixture\",\"parentThreadId\":\"parent\",\"ephemeral\":true}],\"nextCursor\":null}}\n", id)
		}
		f := &rpcFixture{Reader: strings.NewReader(body)}
		connections = append(connections, f)
		return f, nil
	}}
	row, exists, err := c.FindNativeSessionForDelete(context.Background(), id)
	if err != nil || !exists || row.Ref.ID != id || len(connections) != 2 {
		t.Fatal("native target must not disappear through UI filters", row, exists, err)
	}
	for i, conn := range connections {
		params := conn.requests[2]["params"].(map[string]any)
		if params["archived"] != (i == 1) || !conn.closed {
			t.Fatal(params, conn.closed)
		}
		kinds := params["sourceKinds"].([]any)
		if !reflect.DeepEqual(kinds, []any{"cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview", "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown"}) {
			t.Fatal("verification is not exhaustive", kinds)
		}
	}
	if connections[1].requests[3]["params"].(map[string]any)["cursor"] != "archived-page-2" {
		t.Fatal("archive pagination was skipped")
	}
}

func TestNativeDeleteCodexCannotTreatIncompleteArchivedQueryAsAbsence(t *testing.T) {
	count := 0
	c := &CodexRPC{Open: func(context.Context) (io.ReadWriteCloser, error) {
		count++
		body := "{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{\"data\":[],\"nextCursor\":null}}\n"
		if count == 2 {
			body = "{\"id\":1,\"result\":{}}\n{\"id\":2,\"error\":{\"message\":\"archive unavailable\"}}\n"
		}
		return &rpcFixture{Reader: strings.NewReader(body)}, nil
	}}
	if _, _, err := c.FindNativeSessionForDelete(context.Background(), "01900000-0000-7000-8000-000000000001"); err == nil {
		t.Fatal("partial history was treated as verified absence")
	}
}

func TestNativeDeleteCodexCallsPermanentDeleteOnly(t *testing.T) {
	f := &rpcFixture{Reader: strings.NewReader("{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{}}\n")}
	c := &CodexRPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
	id := "01900000-0000-7000-8000-000000000001"
	if err := c.DeleteNativeSession(context.Background(), id, "fixture"); err != nil {
		t.Fatal(err)
	}
	methods := []string{}
	for _, req := range f.requests {
		methods = append(methods, req["method"].(string))
	}
	if !reflect.DeepEqual(methods, []string{"initialize", "initialized", "thread/delete"}) || f.requests[2]["params"].(map[string]any)["threadId"] != id || !f.closed {
		t.Fatal(f)
	}
}

func TestNativeDeleteAGCapabilityRequiresExactCommandAndYes(t *testing.T) {
	for _, help := range []string{"Usage: agy.exe models [flags]\n--yes", "Usage: agy conversations clean [flags] [id...]", "unknown subcommand: conversations"} {
		if supportsAGNativeDelete(help) {
			t.Fatal("unsafe capability", help)
		}
	}
	if !supportsAGNativeDelete("Usage: agy.exe conversations clean [flags] [id...]\n --yes Skip confirmation") {
		t.Fatal("valid command rejected")
	}
}
