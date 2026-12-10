package codex

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

// Exercise the production handoff without a CLI or process: private transport
// identity belongs to this observation, while the server belongs to the app.
func TestPreparedLaunchPreservesTransportIdentityAndCleanupOwnership(t *testing.T) {
	t.Run("handoff", func(t *testing.T) {
		const token = "new-codex-prepared-fixture"
		id := "01900000-0000-7000-8000-000000000001"
		ref := provider.SessionRef{Provider: provider.Codex, ID: id}
		relay := &codexRelay{}
		serviceClosed, relayClosed := 0, 0
		instance := &sharedCodexInstance{generation: 42, done: make(chan struct{}), close: func() { serviceClosed++ }}
		owner := newSharedCodexOwner(nil)
		owner.current = instance
		defer owner.Close()
		var p *Live
		p = newLive(New(nil), func(_ context.Context, dir string, client, server func([]byte), disconnected func()) (preparedLaunch, error) {
			observation := p.referenceSource(token)
			if observation == nil || !observation.active || dir != "synthetic-project" || client == nil || server == nil || disconnected == nil {
				t.Fatal("open preceded observation or lost its callbacks/directory")
			}
			relay.clientObserver, relay.serverObserver, relay.disconnect = client, server, disconnected
			return preparedLaunch{spec: provider.LaunchSpec{Command: "codex", Args: []string{"--remote", "synthetic-relay"}, Close: func() {
				relayClosed++
				observation.mu.Lock()
				active := observation.active
				observation.mu.Unlock()
				if !active {
					t.Error("observation retired before terminal transport cleanup")
				}
				if relay.closeTransport == nil {
					t.Error("native runtime cleanup was not installed")
				} else {
					relay.closeTransport()
				}
			}}, relay: relay, shared: instance}, nil
		}, nil)
		p.nativeTools, p.shared = true, owner
		spec, err := p.PrepareLaunch(context.Background(), provider.OpenRequest{Ref: &ref, Dir: "synthetic-project", RuntimeToken: token})
		if err != nil {
			t.Fatal(err)
		}
		defer spec.Close()
		observation := p.referenceSource(token)
		if observation == nil || observation.relay != relay || observation.generation != instance.generation {
			t.Fatal("private factory relay or service generation was lost")
		}
		if relay.transformClient == nil || relay.consumeServer == nil || relay.closeTransport == nil {
			t.Fatal("native reference runtime was not attached to the prepared relay")
		}
		if spec.Identity == nil || *spec.Identity != ref || !reflect.DeepEqual(spec.Args, []string{"--remote", "synthetic-relay", "resume", id}) {
			t.Fatal("resume identity or native transport arguments were lost", spec)
		}
		spec.Close()
		spec.Close()
		if relayClosed != 1 || observation.active || observation.connected || serviceClosed != 0 || owner.current != instance {
			t.Fatal("terminal cleanup did not run once or closed the app-owned service", relayClosed, serviceClosed)
		}
		p.CloseService()
		if serviceClosed != 1 {
			t.Fatal("app lifecycle did not close its service", serviceClosed)
		}
	})
	t.Run("open-failure", func(t *testing.T) {
		failure := errors.New("synthetic open failure")
		p := newLive(New(nil), func(context.Context, string, func([]byte), func([]byte), func()) (preparedLaunch, error) {
			return preparedLaunch{}, failure
		}, nil)
		if _, err := p.PrepareLaunch(context.Background(), provider.OpenRequest{RuntimeToken: "failed-prepared-fixture"}); !errors.Is(err, failure) {
			t.Fatal(err)
		}
		observation := p.referenceSource("failed-prepared-fixture")
		if observation == nil || observation.active || observation.connected {
			t.Fatal("failed open left an active observation")
		}
	})
}
