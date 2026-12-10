package provider_test

import (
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
