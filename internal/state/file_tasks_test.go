package state

import "testing"

func TestFileTasksAreIndependentRepeatableAndPersisted(t *testing.T) {
	root := t.TempDir()
	s := NewStore(root)
	for _, id := range []string{"first", "second"} {
		if err := s.PutFileTask(FileTask{ID: id, Target: "codex:fixture", Path: "fixture.md", Hash: "hash", Text: "read fixture", Stage: "prepared"}); err != nil {
			t.Fatal(err)
		}
	}
	if changed, err := s.TransitionFileTask("first", "prepared", "dispatching", "", "", ""); err != nil || !changed {
		t.Fatal(changed, err)
	}
	restored := NewStore(root)
	if err := restored.RecoverFileTasks(); err != nil {
		t.Fatal(err)
	}
	items, err := restored.FileTasks()
	if err != nil || len(items) != 2 || items[0].Stage != "unknown" || items[1].Stage != "prepared" {
		t.Fatalf("restored: %#v %v", items, err)
	}
	if changed, err := restored.TransitionFileTask("first", "unknown", "dispatching", "", "", ""); err == nil || changed {
		t.Fatal("unknown must not replay")
	}
	if err = restored.PutFileTask(FileTask{ID: "first", Target: "codex:other", Path: "changed", Hash: "hash", Text: "changed", Stage: "prepared"}); err == nil {
		t.Fatal("immutable request overwritten")
	}
}
