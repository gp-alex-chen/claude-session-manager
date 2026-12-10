package provider_test

import (
	"context"
	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/codex"
)

func TestSessionKeysPreserveClaudeAndSeparateProviders(t *testing.T) {
	id := "01900000-0000-7000-8000-000000000001"
	for _, ref := range []provider.SessionRef{{Provider: provider.Claude, ID: id}, {Provider: provider.Codex, ID: id}} {
		key, err := provider.EncodeKey(ref)
		if err != nil {
			t.Fatal(err)
		}
		got, err := provider.DecodeKey(key)
		if err != nil || got != ref {
			t.Fatalf("round trip %q: %#v %v", key, got, err)
		}
		if ref.Provider == provider.Claude && key != id {
			t.Fatalf("legacy key changed: %q", key)
		}
	}
	for _, key := range []string{"codex:bad-id", "bad provider:abc", "codex:01900000-0000-7000-8000-000000000001&whoami", "new-abc"} {
		if _, err := provider.DecodeKey(key); err == nil {
			t.Fatalf("accepted %q", key)
		}
	}
}

func TestSessionCodecAllowsFutureProvidersWithoutChangingExistingKeys(t *testing.T) {
	ref := provider.SessionRef{Provider: "another-agent", ID: "session/with space"}
	key, err := provider.EncodeKey(ref)
	if err != nil {
		t.Fatal(err)
	}
	got, err := provider.DecodeKey(key)
	if err != nil || got != ref {
		t.Fatalf("extension codec: %q %#v %v", key, got, err)
	}
	r := provider.NewRegistry()
	var nilAdapter *codex.Adapter
	if err := r.Register(nilAdapter); err == nil {
		t.Fatal("accepted typed nil")
	}
}

func TestRegistryRejectsDuplicateAndUnknownProviders(t *testing.T) {
	r := provider.NewRegistry()
	if err := r.Register(codex.New(nil)); err != nil {
		t.Fatal(err)
	}
	if err := r.Register(codex.New(nil)); err == nil {
		t.Fatal("accepted duplicate")
	}
	if _, err := r.Lookup("other"); err == nil {
		t.Fatal("accepted unknown provider")
	}
	d := r.Descriptors()
	if len(d) != 1 || d[0].ID != provider.Codex || d[0].HasUsage || d[0].HasStatus {
		t.Fatalf("capabilities: %#v", d)
	}
}

type activeStatusFixture struct {
	*codex.Adapter
	reads int
}

func (p *activeStatusFixture) Descriptor() provider.Descriptor {
	return provider.Descriptor{ID: "active-fixture"}
}
func (p *activeStatusFixture) Status(context.Context) ([]agent.AgentInfo, error) {
	p.reads++
	return []agent.AgentInfo{{SessionID: "active-row"}}, nil
}

type memorySnapshotFixture struct{ *codex.Adapter }

func (p *memorySnapshotFixture) Descriptor() provider.Descriptor {
	return provider.Descriptor{ID: "memory-fixture"}
}
func (p *memorySnapshotFixture) Snapshot(context.Context) ([]agent.AgentInfo, error) {
	return []agent.AgentInfo{{SessionID: "memory-row"}}, nil
}
func TestRegistrySnapshotRequiresExplicitMemoryCapabilityAndKeepsActiveStatus(t *testing.T) {
	registry := provider.NewRegistry()
	active := &activeStatusFixture{Adapter: codex.New(nil)}
	memory := &memorySnapshotFixture{Adapter: codex.New(nil)}
	if err := registry.Register(active); err != nil {
		t.Fatal(err)
	}
	if err := registry.Register(memory); err != nil {
		t.Fatal(err)
	}
	rows, warnings := registry.StatusSnapshots(context.Background())
	if len(warnings) != 0 || len(rows) != 1 || rows[0].Provider != "memory-fixture" || active.reads != 0 {
		t.Fatal("snapshot fell back to an active source or required Status", rows, warnings, active.reads)
	}
	rows, warnings = registry.Status(context.Background())
	if len(warnings) != 0 || len(rows) != 1 || rows[0].Provider != "active-fixture" || active.reads != 1 {
		t.Fatal("explicit active Status changed", rows, warnings, active.reads)
	}
}
