package state

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReviewStatePersistsRulesAndFrozenRequirements(t *testing.T) {
	root := t.TempDir()
	s := NewStore(root)
	doc, err := s.Reviews()
	if err != nil || len(doc.Rules) != 0 || len(doc.Sessions) != 0 {
		t.Fatalf("initial: %+v %v", doc, err)
	}
	if err = s.PutReviewRule(ReviewRule{ID: "rule-one", Name: "检查", Text: "原要求"}); err != nil {
		t.Fatal(err)
	}
	rec := ReviewSession{ID: "review-one", ParentID: "parent", ParentName: "父会话", RuntimeToken: "new-codex-review-one", Dir: root, Provider: "codex", Requirement: "原要求"}
	if err = s.PutReviewSession(rec); err != nil {
		t.Fatal(err)
	}
	if err = s.PutReviewRule(ReviewRule{ID: "rule-one", Name: "更新", Text: "新要求"}); err != nil {
		t.Fatal(err)
	}
	if err = s.BindReviewRuntime(rec.RuntimeToken, "codex:01900000-0000-7000-8000-000000000001"); err != nil {
		t.Fatal(err)
	}
	if err = s.BindReviewRuntime(rec.RuntimeToken, "codex:01900000-0000-7000-8000-000000000002"); err != nil {
		t.Fatal(err)
	}
	if err = s.DeleteReviewRule("rule-one"); err != nil {
		t.Fatal(err)
	}
	doc, err = NewStore(root).Reviews()
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Rules) != 0 || len(doc.Sessions) != 1 || doc.Sessions[0].Requirement != "原要求" || doc.Sessions[0].ChildID != "codex:01900000-0000-7000-8000-000000000001" {
		t.Fatalf("restart: %+v", doc)
	}
}

func TestReviewStoresPreserveOtherMutationsAndCorruption(t *testing.T) {
	root := t.TempDir()
	a, b := NewStore(root), NewStore(root)
	for _, v := range []struct {
		s  *Store
		id string
	}{{a, "one"}, {b, "two"}} {
		if err := v.s.PutReviewRule(ReviewRule{ID: v.id, Name: v.id, Text: "check"}); err != nil {
			t.Fatal(err)
		}
	}
	doc, err := a.Reviews()
	if err != nil || len(doc.Rules) != 2 {
		t.Fatalf("merged %+v %v", doc, err)
	}
	path := filepath.Join(root, "reviews.json")
	bad := []byte("{broken")
	if err = os.WriteFile(path, bad, 0600); err != nil {
		t.Fatal(err)
	}
	if err = a.PutReviewRule(ReviewRule{ID: "three", Name: "three", Text: "check"}); err == nil {
		t.Fatal("corruption overwritten")
	}
	got, _ := os.ReadFile(path)
	if string(got) != string(bad) {
		t.Fatal("corrupt document changed")
	}
}
