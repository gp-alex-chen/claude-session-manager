package antigravity

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWorkingReviewCallerBoundToNativeProcessAndSession(t *testing.T) {
	pid := uint32(os.Getpid())
	h, bin, started, err := fileProcessDetails(pid)
	if err != nil {
		t.Fatal(err)
	}
	windows.CloseHandle(h)
	id := "01900000-0000-7000-8000-000000000009"
	p := New(Config{})
	r := &antigravityRuntime{dir: t.TempDir(), bin: bin, expectedID: id, identitySeen: true}
	r.snapshotPath = filepath.Join(r.dir, "snapshot.json")
	p.runtimes["review"] = r
	snap := antigravitySnapshot{NativePID: pid, NativeStarted: started, ConversationID: id, AgentState: "working"}
	write := func() {
		b, _ := json.Marshal(snap)
		if err := os.WriteFile(r.snapshotPath, b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write()
	if _, _, err := p.ReviewCaller("review", int(pid), uint32(os.Getppid())); err == nil {
		t.Fatal("accepted unrelated caller")
	}
	if _, _, err := p.ReviewCaller("review", int(pid), pid); err == nil {
		t.Fatal("expected a helper launched by the reviewer")
	}
	if _, err := p.PrepareFileTerminal("review", id); err == nil {
		t.Fatal("working review should not be writable")
	}
}
