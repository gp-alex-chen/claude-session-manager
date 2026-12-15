package codex

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func TestReviewMessagePersistsBeforeNativeWriteAndReturnsReceipt(t *testing.T) {
	p, _, target := referenceFixture(t)
	relay, native := testRelay(t)
	dialRelay(t, relay)
	target.relay = relay
	journal := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		receipt, err := p.SendReviewMessage(context.Background(), target.id, target.dir, "approved report", func() error { close(journal); return nil })
		if err == nil && receipt.TurnID != "review-turn" {
			err = errors.New("wrong receipt")
		}
		done <- err
	}()
	request := <-native.requests
	select {
	case <-journal:
	default:
		t.Fatal("native mutation preceded durable claim")
	}
	var body map[string]json.RawMessage
	json.Unmarshal([]byte(request), &body)
	go native.output.Write([]byte(`{"id":` + string(body["id"]) + `,"result":{"turn":{"id":"review-turn"}}}` + "\n"))
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestReviewMessageNeverClaimsBusyChangedAmbiguousOrDisconnectedTarget(t *testing.T) {
	for _, scenario := range []string{"working", "blocked", "unknown", "directory", "pending", "duplicate", "disconnected"} {
		t.Run(scenario, func(t *testing.T) {
			p, _, target := referenceFixture(t)
			dir := target.dir
			switch scenario {
			case "working", "blocked", "unknown":
				target.state = scenario
			case "directory":
				dir += "-other"
			case "pending":
				target.client([]byte(`{"id":41,"method":"thread/resume","params":{"threadId":"` + target.id + `"}}`))
			case "duplicate":
				other := p.observe("duplicate", dir)
				other.id, other.active, other.connected = target.id, true, true
			case "disconnected":
				target.connected = false
			}
			claimed := false
			if _, err := p.SendReviewMessage(context.Background(), telemetryID, dir, "report", func() error { claimed = true; return nil }); err == nil || claimed {
				t.Fatalf("scenario=%s claim=%v err=%v", scenario, claimed, err)
			}
		})
	}
}

func TestReviewMessageJournalFailureWritesNothing(t *testing.T) {
	p, _, target := referenceFixture(t)
	relay, native := testRelay(t)
	dialRelay(t, relay)
	target.relay = relay
	if _, err := p.SendReviewMessage(context.Background(), target.id, target.dir, "report", func() error { return errors.New("disk failure") }); err == nil {
		t.Fatal("journal failure ignored")
	}
	select {
	case value := <-native.requests:
		t.Fatal("sent without journal:", value)
	default:
	}
	if target.state != "idle" || target.internalSend {
		t.Fatal("failed journal reserved the target")
	}
}

type reviewResumeHistory struct {
	row   provider.Session
	found bool
	err   error
}

func (h reviewResumeHistory) ListSessions(context.Context) ([]provider.Session, error) {
	return []provider.Session{h.row}, h.err
}
func (h reviewResumeHistory) FindNativeSessionForDelete(context.Context, string) (provider.Session, bool, error) {
	return h.row, h.found, h.err
}

func TestReviewResumeRequiresFreshNativeIdentityAndDirectory(t *testing.T) {
	for _, scenario := range []string{"valid", "missing", "directory", "identity", "unavailable"} {
		t.Run(scenario, func(t *testing.T) {
			h := reviewResumeHistory{row: provider.Session{Ref: provider.SessionRef{Provider: provider.Codex, ID: telemetryID}, Dir: `C:\fixture`}, found: true}
			switch scenario {
			case "missing":
				h.found = false
			case "directory":
				h.row.Dir = `C:\other`
			case "identity":
				h.row.Ref.ID = "other"
			case "unavailable":
				h.err = errors.New("history failed")
			}
			p := NewLive(New(h), nil, nil)
			err := p.VerifyReviewResume(context.Background(), telemetryID, `C:\fixture`)
			if (err == nil) != (scenario == "valid") {
				t.Fatalf("scenario=%s err=%v", scenario, err)
			}
		})
	}
}

type pagedConversationHistory struct {
	pages map[string]ReferencePage
}

func (h pagedConversationHistory) ListSessions(context.Context) ([]provider.Session, error) {
	return nil, nil
}
func (h pagedConversationHistory) ReadConversation(_ context.Context, _ string, cursor string) (ReferencePage, error) {
	return h.pages[cursor], nil
}

func TestCodexConversationTranscriptPaginatesInChronologicalOrderAndGuardsCursorLoop(t *testing.T) {
	c2 := "page-2"
	cLoop := "page-2"
	h := pagedConversationHistory{pages: map[string]ReferencePage{
		"": {
			Messages: []ReferenceText{
				{Role: "user", Text: "第二轮提问", TurnID: "t2"},
				{Role: "assistant", Text: "第二轮答复", TurnID: "t2"},
			},
			NextCursor: &c2,
		},
		"page-2": {
			Messages: []ReferenceText{
				{Role: "user", Text: "第一轮提问", TurnID: "t1"},
				{Role: "assistant", Text: "第一轮答复", TurnID: "t1"},
			},
			NextCursor: &cLoop, // duplicate cursor must stop loop cleanly
		},
	}}
	p := NewLive(New(h), nil, nil)
	var reader provider.ConversationReader = p
	got, err := reader.ReadConversationTranscript(context.Background(), telemetryID, "")
	if err != nil {
		t.Fatal(err)
	}
	want := []provider.ConversationMessage{
		{Role: "user", Text: "第一轮提问"},
		{Role: "assistant", Text: "第一轮答复"},
		{Role: "user", Text: "第二轮提问"},
		{Role: "assistant", Text: "第二轮答复"},
	}
	if len(got.Messages) != len(want) {
		t.Fatalf("messages = %+v, want %+v", got.Messages, want)
	}
	for i := range want {
		if got.Messages[i] != want[i] {
			t.Fatalf("message[%d] = %+v, want %+v", i, got.Messages[i], want[i])
		}
	}
	if _, err := p.ReadConversationTranscript(context.Background(), "bad-id", ""); err == nil {
		t.Fatal("invalid codex UUID accepted")
	}
}
