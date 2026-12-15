package claude

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/session"
)

const renameFixtureID = "01900000-0000-7000-8000-000000000001"

func TestClaudeRenameMissingNodeIsActionable(t *testing.T) {
	err := Rename(context.Background(), func(string) (string, error) { return "", errors.New("not found") }, renameFixtureID, "Title", "fixture")
	if err == nil || !strings.Contains(err.Error(), "Node.js 18") {
		t.Fatalf("error=%v", err)
	}
}

func TestClaudeHelperPreservesOperationDiagnosticsAndCancellation(t *testing.T) {
	missing := errors.New("missing fixture")
	lookup := func(string) (string, error) { return "", missing }
	if err := Delete(context.Background(), lookup, renameFixtureID, "fixture"); !errors.Is(err, missing) || !strings.Contains(err.Error(), "Claude 原生删除需要 Node.js") {
		t.Fatal(err)
	}
	if _, err := ReadReviewText(context.Background(), lookup, renameFixtureID, "fixture"); err == nil || err.Error() != "读取 Claude 回复需要 Node.js" {
		t.Fatal(err)
	}
	if _, err := ReadConversationTranscript(context.Background(), lookup, renameFixtureID, "fixture"); err == nil || err.Error() != "导出 Claude 会话需要 Node.js" {
		t.Fatal(err)
	}
	if _, err := ReadConversationTranscript(context.Background(), lookup, "not-a-uuid", "fixture"); err == nil || !strings.Contains(err.Error(), "标识无效") {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	lookup = func(string) (string, error) { return exe, nil }
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // No command is started, and no user session is touched.
	if err := Rename(ctx, lookup, renameFixtureID, "Title", "fixture"); !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "重命名超时或取消") {
		t.Fatal(err)
	}
	if err := Delete(ctx, lookup, renameFixtureID, "fixture"); !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "删除未确认") {
		t.Fatal(err)
	}
	if _, err := ReadReviewText(ctx, lookup, renameFixtureID, "fixture"); !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "读取 Claude 最近回复失败") {
		t.Fatal(err)
	}
	if _, err := ReadConversationTranscript(ctx, lookup, renameFixtureID, "fixture"); !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "超时或取消") {
		t.Fatal(err)
	}
}

func TestClaudeRenameUsesKnownTargetEvenIfUnrelatedHistoryHasWarnings(t *testing.T) {
	called := false
	p := &Adapter{
		History: func() ([]*session.Session, error) {
			return []*session.Session{{ID: renameFixtureID, Dir: "fixture"}}, errors.New("unrelated corrupt history")
		},
		RenameNative: func(_ context.Context, id, name, dir string) error {
			called = id == renameFixtureID && name == "Title" && dir == "fixture"
			return nil
		},
	}
	if err := p.Rename(context.Background(), renameFixtureID, "Title"); err != nil || !called {
		t.Fatalf("valid target blocked: called=%v err=%v", called, err)
	}
}
