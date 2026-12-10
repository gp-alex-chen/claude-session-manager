package provider

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestQuotaCacheThrottleStaleAndAccountChanges(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	calls := 0
	fail := false
	status := "available"
	cache := NewQuotaCache(func(context.Context, ID) (QuotaSnapshot, error) {
		calls++
		if fail {
			return QuotaSnapshot{}, errors.New("network")
		}
		return QuotaSnapshot{Status: status, Windows: []QuotaWindow{{ID: "five_hour", UsedPercent: 20, WindowMinutes: 300}}}, nil
	})
	cache.now = func() time.Time { return now }
	first := cache.Read(context.Background(), Codex, false)
	if first.Status != "available" || first.ReadAt.IsZero() {
		t.Fatal(first)
	}
	cache.Read(context.Background(), Codex, true)
	if calls != 1 {
		t.Fatal("force bypassed minimum interval", calls)
	}
	now = now.Add(31 * time.Second)
	fail = true
	stale := cache.Read(context.Background(), Codex, true)
	if !stale.Stale || len(stale.Windows) != 1 || stale.ReadAt != first.ReadAt {
		t.Fatal(stale)
	}
	now = now.Add(31 * time.Second)
	fail = false
	status = "signed_out"
	signedOut := cache.Read(context.Background(), Codex, true)
	if signedOut.Stale || len(signedOut.Windows) != 0 {
		t.Fatal("old account quota retained", signedOut)
	}
}

func TestQuotaCacheConcurrentReadsCoalesceAndReturnIsolatedValues(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	calls := 0
	c := NewQuotaCache(func(context.Context, ID) (QuotaSnapshot, error) {
		calls++
		close(entered)
		<-release
		return QuotaSnapshot{Status: "available", Windows: []QuotaWindow{{ID: "session", UsedPercent: 50}}}, nil
	})
	var wg sync.WaitGroup
	results := make(chan QuotaSnapshot, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); results <- c.Read(context.Background(), Claude, false) }()
	}
	<-entered
	close(release)
	wg.Wait()
	close(results)
	if calls != 1 {
		t.Fatal(calls)
	}
	for q := range results {
		q.Windows[0].UsedPercent = 100
	}
	if q := c.Read(context.Background(), Claude, false); q.Windows[0].UsedPercent != 50 {
		t.Fatal("cache mutated by caller", q)
	}
}

func TestQuotaCacheAPIModeOnlyRefreshesManually(t *testing.T) {
	now := time.Now()
	calls := 0
	mode := "api"
	fail := false
	c := NewQuotaCache(func(context.Context, ID) (QuotaSnapshot, error) {
		calls++
		if fail {
			return QuotaSnapshot{}, errors.New("network")
		}
		return QuotaSnapshot{Status: "unsupported", AuthMode: mode}, nil
	})
	c.now = func() time.Time { return now }
	c.Read(context.Background(), Codex, false)
	now = now.Add(time.Hour)
	c.Read(context.Background(), Codex, false)
	if calls != 1 {
		t.Fatal("API quota queried automatically", calls)
	}
	fail = true
	q := c.Read(context.Background(), Codex, true)
	if q.AuthMode != "api" || q.Status != "unsupported" || !q.Stale {
		t.Fatal("manual failure lost confirmed API mode", q)
	}
	now = now.Add(time.Hour)
	c.Read(context.Background(), Codex, false)
	if calls != 2 {
		t.Fatal(calls)
	}
	fail = false
	mode = "unknown"
	c.Read(context.Background(), Codex, true)
	now = now.Add(15 * time.Minute)
	c.Read(context.Background(), Codex, false)
	if calls != 4 {
		t.Fatal("manual auth change did not resume normal queries", calls)
	}
}

func TestQuotaCacheUsesFifteenMinutesForAllAutomaticReads(t *testing.T) {
	for _, id := range []ID{Claude, Codex} {
		for _, status := range []string{"available", "error"} {
			now := time.Now()
			calls := 0
			c := NewQuotaCache(func(context.Context, ID) (QuotaSnapshot, error) { calls++; return QuotaSnapshot{Status: status}, nil })
			c.now = func() time.Time { return now }
			c.Read(context.Background(), id, false)
			now = now.Add(15*time.Minute - time.Millisecond)
			c.Read(context.Background(), id, false)
			if calls != 1 {
				t.Fatal(id, status, "refreshed before fifteen minutes", calls)
			}
			now = now.Add(time.Millisecond)
			c.Read(context.Background(), id, false)
			if calls != 2 {
				t.Fatal("did not refresh at fifteen minutes", calls)
			}
			now = now.Add(31 * time.Second)
			c.Read(context.Background(), id, true)
			if calls != 3 {
				t.Fatal("manual refresh blocked by automatic interval", calls)
			}
		}
	}
}
