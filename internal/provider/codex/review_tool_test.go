package codex

import (
	"context"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
)

func TestReviewToolNativeRegistrationAndCallback(t *testing.T) {
	p, source, _ := referenceFixture(t)
	source.generation = 7
	source.turnID = "turn"
	source.turnStatus = "inProgress"
	relay, wire := testRelay(t)
	dialRelay(t, relay)
	source.relay = relay
	host := newNativeReferenceRuntime(p, source, relay)
	defer host.Close()
	raw := []byte(`{"id":1,"method":"thread/start","params":{}}`)
	source.id = ""
	if data, err := host.client(raw); err != nil || strings.Contains(string(data), "theone_review") {
		t.Fatal(string(data), err)
	}
	host.review = func(ctx context.Context, child string, r reviewtool.Request, check func() error) reviewtool.Result {
		if child != "codex:"+source.id || r.Feedback != "核对" || check() != nil {
			return reviewtool.Result{Status: "bad_source"}
		}
		return reviewtool.Result{Status: "accepted"}
	}
	if data, err := host.client(raw); err != nil || !strings.Contains(string(data), "theone_review") || !strings.Contains(string(data), "submit_feedback") || !strings.Contains(string(data), "theone_threads") {
		t.Fatal(string(data), err)
	}
	source.id = "01900000-0000-7000-8000-000000000099"
	for _, args := range []string{`{"feedback":"核对"}`, `{"target":"other"}`} {
		msg := []byte(`{"id":"call","method":"item/tool/call","params":{"namespace":"theone_review","tool":"submit_feedback","arguments":` + args + `,"threadId":"` + source.id + `","turnId":"turn","callId":"` + args[2:5] + `"}}`)
		if !host.server(msg) {
			t.Fatal("review callback not consumed")
		}
		reply := string(<-wire.requests)
		if strings.Contains(reply, "accepted") != strings.Contains(args, "核对") {
			t.Fatal(reply)
		}
	}
}
