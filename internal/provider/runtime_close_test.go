package provider

import (
	"context"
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
