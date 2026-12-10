package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	claudeprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/claude"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

type reviewDeleteFixture struct {
	claudeprovider.Adapter
	exists     bool
	calls      int
	dir        string
	failure    error
	skip       bool
	providerID provider.ID
	onDelete   func()
	closeClaim func(string, string) bool
}

func (f *reviewDeleteFixture) ClaimRuntimeClose(token, id string) bool {
	return f.closeClaim != nil && f.closeClaim(token, id)
}

func (f *reviewDeleteFixture) Descriptor() provider.Descriptor {
	return provider.Descriptor{ID: f.ID(), Name: string(f.ID())}
}

func (f *reviewDeleteFixture) ID() provider.ID {
	if f.providerID != "" {
		return f.providerID
	}
	return provider.Claude
}

func (f *reviewDeleteFixture) NativeDeleteCapability(context.Context) (provider.NativeDeleteCapability, error) {
	return provider.NativeDeleteCapability{Supported: true}, nil
}
func (f *reviewDeleteFixture) FindNativeSessionForDelete(_ context.Context, id string) (provider.Session, bool, error) {
	return provider.Session{Ref: provider.SessionRef{Provider: f.ID(), ID: id}, Dir: f.dir, Name: "审核"}, f.exists, nil
}
func (f *reviewDeleteFixture) DeleteNativeSession(context.Context, string, string) error {
	if f.onDelete != nil {
		f.onDelete()
	}
	f.calls++
	if !f.skip {
		f.exists = false
	}
	return f.failure
}
func reviewDeletionFixture(t *testing.T) (*App, *state.Store, *reviewDeleteFixture, state.ReviewSession) {
	a, s, _, root := testApp(t)
	p := &reviewDeleteFixture{exists: true, dir: root}
	a.providers = provider.NewRegistry()
	_ = a.providers.Register(p)
	rec := state.ReviewSession{ID: "review-test", ParentID: "12345678-abcd-ef01-2345-6789abcdef01", ParentName: "父会话", ChildID: "01900000-0000-7000-8000-000000000001", RuntimeToken: "01900000-0000-7000-8000-000000000001", Provider: "claude", Dir: root, Requirement: "要求副本"}
	if err := s.PutReviewSession(rec); err != nil {
		t.Fatal(err)
	}
	_ = s.PutReviewRule(state.ReviewRule{ID: "rule", Name: "固定要求", Text: "规则"})
	return a, s, p, rec
}
func TestReviewNativeDeleteOnlyRemovesTargetAndSurvivesRestart(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	_ = s.Save(&state.FavState{Ids: []string{rec.ParentID, rec.ChildID}, Aliases: map[string]string{rec.ParentID: "父标题", rec.ChildID: "审核"}, Hidden: []string{rec.ParentID, rec.ChildID}})
	_ = s.SaveOpen([]string{rec.ParentID, rec.ChildID})
	_ = a.GetOpenSessionRefs()
	result, err := a.DeleteNativeReview(rec.ID)
	if err != nil || result.Stage != "deleted" || p.calls != 1 {
		t.Fatal(result, err, p.calls)
	}
	a.Shutdown(context.Background())
	restarted := NewAppWithStore(s)
	doc, err := restarted.LoadReviewState()
	if err != nil || len(doc.Sessions) != 0 || len(doc.Rules) != 1 || len(doc.Deletions) != 0 {
		t.Fatal(doc, err)
	}
	fav, _ := s.Load()
	if fav.Aliases[rec.ParentID] != "父标题" || len(fav.Ids) != 1 || fav.Ids[0] != rec.ParentID {
		t.Fatal(fav)
	}
	for _, id := range restarted.GetOpenSessions() {
		if id == rec.ChildID {
			t.Fatal("deleted review restored")
		}
	}
}
func TestReviewNativeDeleteUnknownNeverAutomaticallyReplays(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	p.failure = errors.New("response lost")
	result, _ := a.DeleteNativeReview(rec.ID)
	if result.Stage != "unknown" || p.calls != 1 {
		t.Fatal(result, p.calls)
	}
	restarted := NewAppWithStore(s)
	restarted.providers = a.providers
	doc, err := restarted.LoadReviewState()
	if err != nil || len(doc.Sessions) != 0 || p.calls != 1 {
		t.Fatal(doc, err, p.calls)
	}
}
func TestReviewNativeDeletePartialLocalFailureCanFinishWithoutDeletingAgain(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	file := filepath.Join(rec.Dir, "favorites.json")
	_ = os.WriteFile(file, []byte("{broken"), 0600)
	result, _ := a.DeleteNativeReview(rec.ID)
	if result.Stage != "cleanup_pending" || p.calls != 1 {
		t.Fatal(result, p.calls)
	}
	doc, _ := s.Reviews()
	if len(doc.Deletions) != 1 || len(doc.Sessions) != 1 {
		t.Fatal(doc)
	}
	_ = os.WriteFile(file, []byte(`{"ids":[],"aliases":{},"hidden":[]}`), 0600)
	result, err := a.CheckReviewDeletion(rec.ID)
	if err != nil || result.Stage != "deleted" || p.calls != 1 {
		t.Fatal(result, err, p.calls)
	}
}
func TestReviewNativeDeleteSkipIsNotReportedAsSuccess(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	p.skip = true
	result, _ := a.DeleteNativeReview(rec.ID)
	doc, _ := s.Reviews()
	if result.Stage != "exists" || len(doc.Sessions) != 1 || len(doc.Deletions) != 0 {
		t.Fatal(result, doc)
	}
}

func TestReviewNativeDeleteClosesLiveRuntimeBeforeNativeDelete(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, s.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	if err := a.terms.Start(rec.RuntimeToken, "fixture", rec.Dir); err != nil {
		t.Fatal(err)
	}
	defer a.terms.CloseAll()
	if result, err := a.DeleteNativeReview(rec.ID); err != nil || result.Stage != "deleted" || p.calls != 1 || a.terms.IsRunning(rec.RuntimeToken) {
		t.Fatal("live runtime was not closed before deletion", result, err, p.calls)
	}
}

func TestReviewNativeDeleteDoesNotKillReviewRuntimeAfterNativeNew(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	rec.RuntimeToken = "new-codex-review-fixture"
	rec.Provider = "codex"
	rec.ChildID = "codex:" + rec.ChildID
	p.providerID = provider.Codex
	a.providers = provider.NewRegistry()
	_ = a.providers.Register(p)
	if err := s.DeleteReviewSession(rec.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.PutReviewSession(rec); err != nil {
		t.Fatal(err)
	}
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, s.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	if err := a.terms.StartUnboundWithOptions(rec.RuntimeToken, "fixture", rec.Dir, nil, nil); err != nil {
		t.Fatal(err)
	}
	defer a.terms.CloseAll()
	another := "codex:01900000-0000-7000-8000-000000000002"
	if err := a.terms.BindIdentity(rec.RuntimeToken, another, true); err != nil {
		t.Fatal(err)
	}
	if result, err := a.DeleteNativeReview(rec.ID); err != nil || result.Stage != "close_retry" || p.calls != 0 || !a.terms.IsRunning(rec.RuntimeToken) {
		t.Fatal("deletion killed or ignored the switched runtime", result, err, p.calls)
	}
	ids := a.terms.OpenIDs()
	if len(ids) != 1 || ids[0] != another {
		t.Fatal(ids)
	}
}

func TestReviewNativeDeleteDuplicateRequestAndUnknownRestartNeverReplay(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	a.review.deleteMu.Lock()
	result, err := a.DeleteNativeReview(rec.ID)
	a.review.deleteMu.Unlock()
	if err == nil || result.Stage != "busy" || p.calls != 0 {
		t.Fatal(result, err, p.calls)
	}
	p.skip = true
	p.failure = errors.New("native result unknown")
	_ = s.SaveOpen([]string{rec.ChildID})
	_ = a.GetOpenSessionRefs()
	result, err = a.DeleteNativeReview(rec.ID)
	if err != nil || result.Stage != "unknown" {
		t.Fatal(result, err)
	}
	// Pending is durable before shutdown; restart performs only verification.
	if _, err = a.DeleteNativeReview(rec.ID); err == nil || p.calls != 1 {
		t.Fatal("duplicate destructive call", err, p.calls)
	}
	a.Shutdown(context.Background())
	restarted := NewAppWithStore(s)
	restarted.providers = a.providers
	doc, err := restarted.LoadReviewState()
	if err != nil || len(doc.Sessions) != 1 || len(doc.Deletions) != 0 || p.calls != 1 {
		t.Fatal(doc, err, p.calls)
	}
	for _, id := range restarted.GetOpenSessions() {
		if id == rec.ChildID {
			t.Fatal("uncertain deletion restored automatically")
		}
	}
}
func TestReviewNativeDeleteRejectsDirectoryMismatchAndBlocksPendingRestore(t *testing.T) {
	a, s, p, rec := reviewDeletionFixture(t)
	p.dir = filepath.Join(rec.Dir, "different")
	if _, err := a.DeleteNativeReview(rec.ID); err == nil || p.calls != 0 {
		t.Fatal(err, p.calls)
	}
	p.dir = rec.Dir
	if err := s.BeginReviewDeletion(rec.ID, rec.ChildID); err != nil {
		t.Fatal(err)
	}
	if _, err := a.StartSession(rec.ChildID, rec.Dir); err == nil {
		t.Fatal("pending deletion resumed")
	}
	_ = s.SaveOpen([]string{rec.ChildID})
	if refs := a.GetOpenSessionRefs(); len(refs) != 0 {
		t.Fatal(refs)
	}
}
