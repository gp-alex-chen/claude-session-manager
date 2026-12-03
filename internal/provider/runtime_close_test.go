package provider

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReviewCloseCodexUsesNativeIdentityAndRetiresTransport(t *testing.T) {
	for _, mode := range []string{"target", "switched", "pending", "writing", "failed"} {
		t.Run(mode, func(t *testing.T) {
			p := NewCodexLive(NewCodex(nil), nil, nil)
			o := p.observe("new-codex-review-test", "fixture")
			o.id = "01900000-0000-7000-8000-000000000001"
			o.connected = true
			o.relay = &codexRelay{writeGate: make(chan struct{}, 1), done: make(chan struct{})}
			id := o.id
			if mode == "switched" {
				o.id = "01900000-0000-7000-8000-000000000002"
			}
			if mode == "pending" {
				o.client([]byte(`{"id":1,"method":"thread/start","params":{}}`))
			}
			if mode == "failed" {
				o.client([]byte(`{"id":1,"method":"thread/start","params":{}}`))
				o.server([]byte(`{"id":1,"error":{"message":"synthetic failure"}}`))
			}
			if mode == "writing" {
				o.relay.writeGate <- struct{}{}
			}
			matched := p.ClaimRuntimeClose(o.token, id)
			if matched != (mode == "target" || mode == "failed") {
				t.Fatal(mode, matched)
			}
			if mode == "target" || mode == "failed" {
				if !o.closing {
					t.Fatal("observer not retired")
				}
				if err := o.relay.acquireWrite(context.Background()); err == nil {
					t.Fatal("late native request passed retired transport")
				}
			}
		})
	}
}

func TestReviewCloseAntigravityRequiresFreshConfirmedUnambiguousIdentity(t *testing.T) {
	for _, mode := range []string{"target", "switched", "unknown", "ambiguous", "busy"} {
		t.Run(mode, func(t *testing.T) {
			p := NewAntigravity(AntigravityConfig{})
			id := "01900000-0000-7000-8000-000000000001"
			path := filepath.Join(t.TempDir(), "status.json")
			r := &antigravityRuntime{snapshotPath: path, expectedID: id, dir: "fixture", ambiguous: mode == "ambiguous"}
			p.runtimes["new-antigravity-review-test"] = r
			if err := WriteAntigravitySnapshot(strings.NewReader(`{"conversation_id":"`+id+`","agent_state":"idle"}`), path); err != nil {
				t.Fatal(err)
			}
			p.refresh("new-antigravity-review-test", r)
			observed := id
			if mode == "switched" {
				observed = "01900000-0000-7000-8000-000000000002"
			}
			if mode == "unknown" {
				observed = ""
			}
			if err := WriteAntigravitySnapshot(strings.NewReader(`{"conversation_id":"`+observed+`","agent_state":"idle"}`), path); err != nil {
				t.Fatal(err)
			}
			if mode == "busy" {
				unlock, err := lockAntigravitySnapshot(path, true)
				if err != nil {
					t.Fatal(err)
				}
				defer unlock()
			}
			if p.ClaimRuntimeClose("new-antigravity-review-test", id) != (mode == "target") {
				t.Fatal(mode)
			}
			if mode == "target" {
				if err := os.WriteFile(path, []byte(`{"conversation_id":"01900000-0000-7000-8000-000000000002"}`), 0600); err != nil {
					t.Fatal(err)
				}
				p.refresh("new-antigravity-review-test", r)
				if !r.closing || r.ambiguous {
					t.Fatal("retired identity changed")
				}
			}
		})
	}
}
