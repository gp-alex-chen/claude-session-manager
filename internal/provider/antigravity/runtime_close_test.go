package antigravity

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReviewCloseAntigravityRequiresFreshConfirmedUnambiguousIdentity(t *testing.T) {
	for _, mode := range []string{"target", "switched", "unknown", "ambiguous", "busy"} {
		t.Run(mode, func(t *testing.T) {
			p := New(Config{})
			id := "01900000-0000-7000-8000-000000000001"
			path := filepath.Join(t.TempDir(), "status.json")
			r := &antigravityRuntime{snapshotPath: path, expectedID: id, dir: "fixture", ambiguous: mode == "ambiguous"}
			p.runtimes["new-antigravity-review-test"] = r
			if err := WriteSnapshot(strings.NewReader(`{"conversation_id":"`+id+`","agent_state":"idle"}`), path); err != nil {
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
			if err := WriteSnapshot(strings.NewReader(`{"conversation_id":"`+observed+`","agent_state":"idle"}`), path); err != nil {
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
