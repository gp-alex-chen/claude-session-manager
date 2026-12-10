package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	claudeprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/claude"
	codexprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/codex"
	"github.com/gp-alex-chen/claude-session-manager/internal/session"
)

type countedFilterHistory struct {
	calls int
	err   error
	rows  []provider.Session
}

func (h *countedFilterHistory) ListSessions(context.Context) ([]provider.Session, error) {
	h.calls++
	return h.rows, h.err
}

func TestFilteredHistorySkipsUnselectedAdaptersAndFiltersArchive(t *testing.T) {
	a, store, _, _ := testApp(t)
	id := "01900000-0000-7000-8000-000000000001"
	h := &countedFilterHistory{rows: []provider.Session{{Ref: provider.SessionRef{Provider: provider.Codex, ID: id}, Dir: "fixture", Name: "Codex"}}}
	if err := a.providers.Register(codexprovider.New(h)); err != nil {
		t.Fatal(err)
	}
	claudeCalls := 0
	p, _ := a.providers.Lookup(provider.Claude)
	p.(*claudeprovider.Adapter).History = func() ([]*session.Session, error) {
		claudeCalls++
		return []*session.Session{{ID: id, Dir: "fixture", Name: "Claude"}}, nil
	}
	list, err := a.ListSessionsForProviders([]string{"claude", "claude"})
	if err != nil || len(list.Sessions) != 1 || list.Sessions[0].Provider != "claude" || h.calls != 0 || claudeCalls != 1 || !reflect.DeepEqual(list.SucceededProviders, []string{"claude"}) {
		t.Fatalf("query=%+v calls=%d/%d err=%v", list, claudeCalls, h.calls, err)
	}
	if err := store.SetHidden(id, true); err != nil {
		t.Fatal(err)
	}
	if err := store.SetHidden("codex:"+id, true); err != nil {
		t.Fatal(err)
	}
	list, err = a.ListSessionsForProviders([]string{"claude"})
	if err != nil || len(list.Sessions) != 0 || len(list.ArchivedSessions) != 1 ||
		list.ArchivedSessions[0].ID != id || claudeCalls != 2 || h.calls != 0 {
		t.Fatalf("combined list=%+v calls=%d/%d err=%v", list, claudeCalls, h.calls, err)
	}
	hidden, err := a.ListHiddenSessionsForProviders([]string{"claude"})
	if err != nil || len(hidden.Sessions) != 1 || hidden.Sessions[0].ID != id || h.calls != 0 {
		t.Fatalf("archive=%+v err=%v", hidden, err)
	}
	for _, ids := range [][]string{nil, {}, {"unknown"}, {"claude", "unknown"}} {
		if _, err := a.ListSessionsForProviders(ids); err == nil {
			t.Fatalf("accepted providers=%v", ids)
		}
	}
	if claudeCalls != 3 || h.calls != 0 {
		t.Fatal("invalid selection invoked adapters")
	}
}

func TestRefreshHistoryBypassesOnlyTheRequestedCache(t *testing.T) {
	a, _, _, _ := testApp(t)
	ref := provider.SessionRef{Provider: provider.Codex, ID: "01900000-0000-7000-8000-000000000001"}
	history := &countedFilterHistory{rows: []provider.Session{{Ref: ref, Dir: "fixture", Name: "before"}}}
	if err := a.providers.Register(codexprovider.New(history)); err != nil {
		t.Fatal(err)
	}
	claude, _ := a.providers.Lookup(provider.Claude)
	claudeReads := 0
	claude.(*claudeprovider.Adapter).FreshHistory = func() ([]*session.Session, error) {
		claudeReads++
		return nil, nil
	}
	if _, err := a.ListSessionsForProviders([]string{"codex"}); err != nil {
		t.Fatal(err)
	}
	history.rows[0].Name = "after"
	cached, err := a.ListSessionsForProviders([]string{"codex"})
	if err != nil || len(cached.Sessions) != 1 || cached.Sessions[0].Name != "before" || history.calls != 1 {
		t.Fatalf("expected cached history: %v err=%v calls=%d", cached, err, history.calls)
	}
	fresh, err := a.RefreshSessionsForProviders([]string{"codex", "codex"})
	if err != nil || len(fresh.Sessions) != 1 || fresh.Sessions[0].Name != "after" || history.calls != 2 || claudeReads != 0 {
		t.Fatalf("expected fresh Codex history: %v err=%v codex=%d claude=%d", fresh, err, history.calls, claudeReads)
	}
}

func TestFilteredHistoryFailureIsNotReportedAsAnEmptySuccessfulBaseline(t *testing.T) {
	a, _, _, _ := testApp(t)
	path := filepath.Join(t.TempDir(), "not-a-directory")
	if err := os.WriteFile(path, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	a.sessionCatalog = session.NewCatalog(path)
	for i := 0; i < 2; i++ {
		result, err := a.ListSessionsForProviders([]string{"claude"})
		if err != nil || len(result.SucceededProviders) != 0 || len(result.Warnings) == 0 {
			t.Fatalf("unsafe baseline=%+v err=%v", result, err)
		}
	}
	h := &countedFilterHistory{err: errors.New("Codex unavailable")}
	if err := a.providers.Register(codexprovider.New(h)); err != nil {
		t.Fatal(err)
	}
	result, err := a.ListSessionsForProviders([]string{"codex"})
	if err != nil || len(result.SucceededProviders) != 0 || len(result.Warnings) != 1 {
		t.Fatalf("failed provider=%+v err=%v", result, err)
	}
}

func TestOpenSessionRefsDecodeProviderIdentityAndSkipInvalidKeys(t *testing.T) {
	a, store, logs, _ := testApp(t)
	if err := a.providers.Register(codexprovider.New(nil)); err != nil {
		t.Fatal(err)
	}
	id := "01900000-0000-7000-8000-000000000001"
	if err := store.SaveOpen([]string{id, "codex:" + id, "unknown:abc", "codex:invalid", "claude:" + id}); err != nil {
		t.Fatal(err)
	}
	refs := a.GetOpenSessionRefs()
	want := []OpenSessionRef{{ID: id, Provider: "claude"}, {ID: "codex:" + id, Provider: "codex"}}
	if !reflect.DeepEqual(refs, want) || !containsLog(*logs, "忽略无效恢复会话") {
		t.Fatalf("refs=%v logs=%v", refs, *logs)
	}
}
