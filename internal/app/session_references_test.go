package app

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/antigravity"
	claudeprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/claude"
	codexprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/codex"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

type refTestPty struct {
	read chan struct{}
}

func (p *refTestPty) Read([]byte) (int, error) {
	<-p.read
	return 0, os.ErrClosed
}
func (p *refTestPty) Write(b []byte) (int, error) { return len(b), nil }
func (p *refTestPty) Resize(int, int) error       { return nil }
func (p *refTestPty) Close() error {
	select {
	case <-p.read:
	default:
		close(p.read)
	}
	return nil
}

type fakeCodexExportHistory struct {
	pages map[string]codexprovider.ReferencePage
}

func (h fakeCodexExportHistory) ListSessions(context.Context) ([]provider.Session, error) {
	return nil, nil
}
func (h fakeCodexExportHistory) ReadConversation(_ context.Context, _ string, cursor string) (codexprovider.ReferencePage, error) {
	return h.pages[cursor], nil
}

func TestExportSessionReferenceAcrossAllThreeProvidersAndCrossProject(t *testing.T) {
	a, _, _, _ := testApp(t)
	targetDir := t.TempDir()
	sourceDir := filepath.Join(t.TempDir(), "audio-dsp-project")

	// Start a live target terminal pinned to targetDir.
	pty := &refTestPty{read: make(chan struct{})}
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, nil, func(string, string, int, int, []string) (terminal.Pty, error) {
		return pty, nil
	})
	t.Cleanup(func() { a.terms.CloseAll() })
	if err := a.terms.Start("target-term", "fixture", targetDir); err != nil {
		t.Fatal(err)
	}

	// 1. Wire Claude fake transcript reader.
	claudeID := "01900000-0000-7000-8000-000000000011"
	pClaude, err := a.providers.Lookup(provider.Claude)
	if err != nil {
		t.Fatal(err)
	}
	claudeTurn := 1
	pClaude.(*claudeprovider.Adapter).ReadTranscript = func(_ context.Context, id, dir string) (provider.ConversationTranscript, error) {
		if id != claudeID || dir != sourceDir {
			t.Fatalf("claude ReadTranscript got id=%q dir=%q", id, dir)
		}
		msgs := []provider.ConversationMessage{
			{Role: "user", Text: "排查 WASAPI 缓冲区爆音"},
			{Role: "assistant", Text: "需要对齐采样率到 48kHz。"},
		}
		if claudeTurn > 1 {
			msgs = append(msgs,
				provider.ConversationMessage{Role: "user", Text: "补一条复现步骤"},
				provider.ConversationMessage{Role: "assistant", Text: "已补充复现和避坑清单。"},
			)
		}
		return provider.ConversationTranscript{Messages: msgs}, nil
	}

	// 2. Register Codex with fake conversation history.
	codexID := "01900000-0000-7000-8000-000000000022"
	codexLive := codexprovider.NewLive(codexprovider.New(fakeCodexExportHistory{
		pages: map[string]codexprovider.ReferencePage{
			"": {Messages: []codexprovider.ReferenceText{
				{Role: "user", Text: "梳理 FFT 滤波坑点", TurnID: "t1"},
				{Role: "assistant", Text: "注意窗函数边界衰减。", TurnID: "t1"},
			}},
		},
	}), nil, nil)
	if err := a.providers.Register(codexLive); err != nil {
		t.Fatal(err)
	}

	// 3. Register Antigravity backed by a temp transcript.jsonl.
	agID := "01900000-0000-7000-8000-000000000033"
	agHome := t.TempDir()
	agTranscript := filepath.Join(agHome, ".gemini", "antigravity-cli", "brain", agID, ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(agTranscript), 0700); err != nil {
		t.Fatal(err)
	}
	agBody := `{"step_index":0,"type":"USER_INPUT","source":"USER_EXPLICIT","status":"DONE","content":"<USER_REQUEST>\n总结音频降噪踩坑\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nignore\n</ADDITIONAL_METADATA>"}` + "\n" +
		`{"step_index":1,"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"第一，避免在音频回调线程分配内存。"}` + "\n"
	if err := os.WriteFile(agTranscript, []byte(agBody), 0600); err != nil {
		t.Fatal(err)
	}
	agAdapter := antigravity.New(antigravity.Config{
		Getenv: func(k string) string {
			if k == "USERPROFILE" {
				return agHome
			}
			return ""
		},
	})
	if err := a.providers.Register(agAdapter); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		key       string
		provider  string
		agentName string
		sessionID string
		rawName   string
		wantName  string
		wantSnip  string
	}{
		{
			key:       claudeID,
			provider:  "claude",
			agentName: "Claude",
			sessionID: claudeID,
			rawName:   "音频爆音排查\n第二行",
			wantName:  "音频爆音排查 第二行",
			wantSnip:  "需要对齐采样率到 48kHz。",
		},
		{
			key:       "codex:" + codexID,
			provider:  "codex",
			agentName: "Codex",
			sessionID: codexID,
			rawName:   "FFT 调优",
			wantName:  "FFT 调优",
			wantSnip:  "注意窗函数边界衰减。",
		},
		{
			key:       "antigravity:" + agID,
			provider:  "antigravity",
			agentName: "Antigravity",
			sessionID: agID,
			rawName:   "   ", // blank name must fall back to first user line
			wantName:  "总结音频降噪踩坑",
			wantSnip:  "第一，避免在音频回调线程分配内存。",
		},
	}

	for _, tc := range cases {
		t.Run(tc.provider, func(t *testing.T) {
			got, err := a.ExportSessionReference("target-term", tc.key, sourceDir, tc.rawName)
			if err != nil {
				t.Fatal(err)
			}
			wantPath := filepath.Join(targetDir, ".theone", "refs", tc.provider+"-"+tc.sessionID+".md")
			if got.Provider != tc.provider || got.AgentName != tc.agentName || got.SessionID != tc.sessionID ||
				got.Key != tc.key || got.Name != tc.wantName || got.SourceDir != sourceDir ||
				got.Path != wantPath || got.TurnCount != 1 || got.Truncated {
				t.Fatalf("unexpected export dto: %+v", got)
			}
			raw, err := os.ReadFile(got.Path)
			if err != nil {
				t.Fatal(err)
			}
			md := string(raw)
			for _, mustContain := range []string{
				"# 引用会话快照：" + tc.wantName,
				"- **Agent**：" + tc.agentName,
				"- **会话 ID**：`" + tc.sessionID + "`",
				"- **原项目目录**：`" + sourceDir + "`",
				"## 对话轮次目录",
				"## 第 1 轮",
				tc.wantSnip,
			} {
				if !strings.Contains(md, mustContain) {
					t.Fatalf("exported markdown missing %q:\n%s", mustContain, md)
				}
			}
		})
	}

	// Verify .theone/refs/.gitignore was created in targetDir.
	gi, err := os.ReadFile(filepath.Join(targetDir, ".theone", "refs", ".gitignore"))
	if err != nil || string(gi) != "*\n" {
		t.Fatalf(".gitignore = %q err=%v", string(gi), err)
	}

	// Verify re-exporting refreshes the snapshot in place.
	claudeTurn = 2
	refreshed, err := a.ExportSessionReference("target-term", claudeID, sourceDir, "音频爆音排查")
	if err != nil || refreshed.TurnCount != 2 {
		t.Fatalf("refresh = %+v err=%v", refreshed, err)
	}
	raw, err := os.ReadFile(refreshed.Path)
	if err != nil || !strings.Contains(string(raw), "## 第 2 轮") || !strings.Contains(string(raw), "已补充复现和避坑清单。") {
		t.Fatalf("refreshed markdown missing turn 2:\n%s", string(raw))
	}
}

func TestExportSessionReferenceRejectsClosedTerminalAndInvalidKey(t *testing.T) {
	a, _, _, _ := testApp(t)
	if _, err := a.ExportSessionReference("missing-term", "01900000-0000-7000-8000-000000000011", "", "demo"); err == nil || !strings.Contains(err.Error(), "已关闭") {
		t.Fatalf("expected closed terminal error, got %v", err)
	}
	pty := &refTestPty{read: make(chan struct{})}
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, nil, func(string, string, int, int, []string) (terminal.Pty, error) {
		return pty, nil
	})
	t.Cleanup(func() { a.terms.CloseAll() })
	if err := a.terms.Start("live", "fixture", t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if _, err := a.ExportSessionReference("live", "codex:not-a-uuid", "", "demo"); err == nil {
		t.Fatal("invalid codex key accepted")
	}
	if _, err := a.ExportSessionReference("live", "unknown:abc", "", "demo"); err == nil {
		t.Fatal("unknown provider accepted")
	}
}

func TestFormatSessionReferenceMarkdownBoundsMiddleTurnsWhilePreservingOutlineAndUTF8(t *testing.T) {
	turns := []conversationTurn{
		{Index: 1, User: "首轮目标：建立音频管线", Assistants: []string{"收到，先定采样率。"}},
		{Index: 2, User: "中间步骤二", Assistants: []string{strings.Repeat("中文详情二", 40)}},
		{Index: 3, User: "中间步骤三", Assistants: []string{strings.Repeat("中文详情三", 40)}},
		{Index: 4, User: "中间步骤四", Assistants: []string{strings.Repeat("中文详情四", 40)}},
		{Index: 5, User: "尾轮结论：修复完成", Assistants: []string{"根因是缓冲溢出，已上线验证。"}},
	}
	md, truncated := formatSessionReferenceMarkdownWithBudget(sessionRefDocMeta{
		AgentName: "Codex",
		SessionID: "01900000-0000-7000-8000-000000000099",
		Name:      "音频管线排错",
		SourceDir: `D:\work\audio`,
		Exported:  time.Date(2026, 12, 15, 18, 30, 0, 0, time.UTC),
	}, turns, false, 450, 200)
	if !truncated {
		t.Fatal("expected truncation under small budget")
	}
	if !utf8.ValidString(md) {
		t.Fatal("truncated markdown broke UTF-8")
	}
	for _, want := range []string{
		"已裁剪（共 5 轮",
		"1. 首轮目标：建立音频管线",
		"3. 中间步骤三",
		"5. 尾轮结论：修复完成",
		"## 第 1 轮",
		"## 第 5 轮",
		"已省略中间第",
	} {
		if !strings.Contains(md, want) {
			t.Fatalf("markdown missing %q:\n%s", want, md)
		}
	}
}
