package provider

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestAGFileTargetRequiresFreshIdentityIdleAndProcessProof(t *testing.T) {
	root := t.TempDir()
	id := "01900000-0000-7000-8000-000000000001"
	p := NewAntigravity(AntigravityConfig{TempRoot: root})
	r := &antigravityRuntime{dir: root, bin: "fixture.exe", snapshotPath: filepath.Join(root, "snapshot.json"), expectedID: id, identitySeen: true}
	p.runtimes["runtime"] = r
	write := func(snapshot antigravitySnapshot) {
		t.Helper()
		data, _ := json.Marshal(snapshot)
		if err := os.WriteFile(r.snapshotPath, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(antigravitySnapshot{ConversationID: id, AgentState: "idle"})
	target, err := p.PrepareFileTerminal("runtime", id)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = p.GuardFileTerminal(target, 1); err == nil {
		t.Fatal("status idle without native process proof accepted")
	}
	for _, snapshot := range []antigravitySnapshot{
		{ConversationID: "01900000-0000-7000-8000-000000000002", AgentState: "idle"},
		{ConversationID: id, AgentState: "working"},
		{ConversationID: id, AgentState: "idle", ConfirmationPending: true},
	} {
		write(snapshot)
		if _, err = p.PrepareFileTerminal("runtime", id); err == nil {
			t.Fatalf("unsafe snapshot accepted: %#v", snapshot)
		}
	}
	write(antigravitySnapshot{ConversationID: id, AgentState: "idle"})
	r.ambiguous = true
	if _, err = p.PrepareFileTerminal("runtime", id); err == nil {
		t.Fatal("ambiguous native identity accepted")
	}
}
