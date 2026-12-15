//go:build windows && integration

package codex

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
)

func TestReviewFeedbackNativeToolIntegration(t *testing.T) {
	var requested, received atomic.Bool
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Tools, Input json.RawMessage
			Text         struct{ Format struct{ Type string } }
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		text := "REVIEW_TOOL_DONE"
		if req.Text.Format.Type == "json_schema" {
			text = `{"title":"Review"}`
		} else if !requested.Swap(true) {
			if !strings.Contains(string(req.Tools), "submit_feedback") {
				t.Error("review tool missing from native model catalog")
			}
			emitSharedFixtureResponse(w, map[string]any{"type": "function_call", "id": "fc_review", "call_id": "review_once", "namespace": "theone_review", "name": "submit_feedback", "arguments": `{"feedback":"复核","instruction":"只核对"}`, "status": "completed"})
			return
		} else if strings.Contains(string(req.Input), "synthetic-review-receipt") {
			received.Store(true)
		}
		emitSharedFixtureResponse(w, map[string]any{"type": "message", "id": "msg_review", "role": "assistant", "phase": "final_answer", "status": "completed", "content": []any{map[string]any{"type": "output_text", "text": text, "annotations": []any{}}}})
	}))
	defer model.Close()
	bin, home, dir, _, env := codexIntegrationFixtureForProvider(t, "local_fixture")
	config := fmt.Sprintf("model=\"test-model\"\nmodel_provider=\"local_fixture\"\n[model_providers.local_fixture]\nname=\"Local fixture\"\nbase_url=%q\nwire_api=\"responses\"\nrequires_openai_auth=false\nsupports_websockets=false\n[features]\nplugins=false\nremote_control=false\n[projects.%q]\ntrust_level=\"trusted\"\n", model.URL+"/v1", dir)
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "auth.json"), []byte(`{"OPENAI_API_KEY":"TEST_NOT_REAL_NO_MODEL_TURN"}`), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
	defer cancel()
	changed := make(chan struct{}, 1)
	live := newSharedCodexLive(func(string) (string, error) { return bin, nil }, env, home, func() {
		select {
		case changed <- struct{}{}:
		default:
		}
	})
	defer live.CloseService()
	var calls atomic.Int32
	req := provider.OpenRequest{Dir: dir, RuntimeToken: "review", ReviewFeedback: func(ctx context.Context, child string, r reviewtool.Request, check func() error) reviewtool.Result {
		if !strings.HasPrefix(child, "codex:") || check() != nil || r.Feedback != "复核" || r.Instruction != "只核对" {
			return reviewtool.Result{Status: "rejected"}
		}
		calls.Add(1)
		return reviewtool.Result{Status: "accepted", TaskID: "synthetic-review-receipt"}
	}}
	term := startNativePreviewTerminal(t, ctx, live, env, req, changed)
	defer term.Close()
	typed, sent := false, false
	for {
		rows, _ := live.Status(ctx)
		output := term.output.String()
		if !typed && len(rows) > 0 && rows[0].State == "idle" && strings.Contains(output, "test-model") {
			typed = true
			term.pty.Write([]byte("\x1b[200~REVIEW_FEEDBACK_REQUEST\x1b[201~"))
		}
		if typed && !sent && strings.Contains(output, "REVIEW_FEEDBACK_REQUEST") {
			sent = true
			term.pty.Write([]byte("\r"))
		}
		if sent && strings.Contains(output, "REVIEW_TOOL_DONE") {
			if !received.Load() || calls.Load() != 1 {
				t.Fatal("tool receipt missing or duplicate call", received.Load(), calls.Load())
			}
			return
		}
		select {
		case <-changed:
		case <-ctx.Done():
			t.Fatalf("review timeout: called=%d, received=%v, %s", calls.Load(), received.Load(), output)
		}
	}
}
