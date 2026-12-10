package antigravity

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func agReviewTextFixture(t *testing.T, body []byte) (*Adapter, string) {
	t.Helper()
	home := t.TempDir()
	id := "01900000-0000-7000-8000-000000000001"
	path := filepath.Join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, body, 0600); err != nil {
		t.Fatal(err)
	}
	p := New(Config{Getenv: func(key string) string {
		if key == "USERPROFILE" {
			return home
		}
		return ""
	}, Lookup: func(string) (string, error) { t.Fatal("offline text read must not launch a CLI"); return "", nil }})
	return p, id
}

func agReviewStep(index int, kind, source, status, content string) string {
	data, _ := json.Marshal(map[string]any{"step_index": index, "type": kind, "source": source, "status": status, "content": content})
	return string(data) + "\n"
}

func TestAntigravityReviewTextReadsLatestCompletedReply(t *testing.T) {
	body := agReviewStep(2, "PLANNER_RESPONSE", "MODEL", "DONE", "old") +
		agReviewStep(8, "PLANNER_RESPONSE", "MODEL", "DONE", "最新审核结果\n依据与结论") +
		agReviewStep(9, "USER_INPUT", "USER_EXPLICIT", "DONE", "user request") +
		agReviewStep(10, "THOUGHT", "MODEL", "DONE", "hidden thinking") +
		agReviewStep(11, "TOOL_RESULT", "TOOL", "DONE", "tool output") +
		agReviewStep(12, "PLANNER_RESPONSE", "MODEL", "ACTIVE", "unfinished") +
		agReviewStep(2, "PLANNER_RESPONSE", "MODEL", "DONE", "late old snapshot") + `{"step_index":13,"type":"PLANNER_RESPONSE"`
	p, id := agReviewTextFixture(t, []byte(body))
	var source provider.ReviewTextSource = p
	result, err := source.ReadReviewText(context.Background(), id, "")
	if err != nil || result.Text != "最新审核结果\n依据与结论" || result.Truncated || result.SourceID != id+":step:8" {
		t.Fatal(result, err)
	}
}

func TestAntigravityReviewTextBoundsHistoryAndUnicode(t *testing.T) {
	expected := strings.Repeat("中😀", 7000)
	body := strings.Repeat("x", (4<<20)+100) + "\n" + agReviewStep(8, "PLANNER_RESPONSE", "MODEL", "DONE", expected)
	p, id := agReviewTextFixture(t, []byte(body))
	result, err := p.ReadReviewText(context.Background(), id, "")
	if err != nil || !result.Truncated || len(result.Text) > 32<<10 || !utf8.ValidString(result.Text) || !strings.HasPrefix(expected, result.Text) {
		t.Fatal(result.Truncated, len(result.Text), err)
	}
}

func TestAntigravityReviewTextReportsMissingAndEmptyHistory(t *testing.T) {
	p, id := agReviewTextFixture(t, []byte(agReviewStep(1, "USER_INPUT", "USER_EXPLICIT", "DONE", "request")))
	if _, err := p.ReadReviewText(context.Background(), id, ""); err == nil {
		t.Fatal("empty assistant history accepted")
	}
	if _, err := p.ReadReviewText(context.Background(), "01900000-0000-7000-8000-000000000002", ""); err == nil {
		t.Fatal("missing transcript accepted")
	}
	if _, err := p.ReadReviewText(context.Background(), "../other", ""); err == nil {
		t.Fatal("invalid identity accepted")
	}
}
