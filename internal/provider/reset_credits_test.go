package provider

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

type resetCreditFixture struct {
	mu          sync.Mutex
	snapshot    QuotaSnapshot
	calls       int
	keys        []string
	ids         []string
	outcome     string
	refreshFail bool
}

func (f *resetCreditFixture) ReadResetCredits(context.Context) (QuotaSnapshot, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return cloneQuota(f.snapshot), nil
}
func (f *resetCreditFixture) RedeemResetCredit(_ context.Context, account, credit, key string, retry bool) (ResetCreditRedemption, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if account != f.snapshot.AccountKey {
		return ResetCreditRedemption{}, errors.New("account changed")
	}
	f.calls++
	f.keys = append(f.keys, key)
	f.ids = append(f.ids, credit)
	outcome := f.outcome
	if outcome == "" {
		outcome = "reset"
	}
	if outcome == "unknown" {
		f.snapshot.ResetCredits = &ResetCreditsSummary{AvailableCount: 0, Credits: []ResetCredit{}}
		return ResetCreditRedemption{Outcome: outcome}, nil
	}
	f.snapshot.ResetCredits = &ResetCreditsSummary{AvailableCount: 0, Credits: []ResetCredit{}}
	f.snapshot.Windows[0].UsedPercent = 0
	result := ResetCreditRedemption{Outcome: outcome}
	if !f.refreshFail {
		q := cloneQuota(f.snapshot)
		result.Snapshot = &q
	}
	return result, nil
}
func resetServiceFixture() (*ResetCreditService, *resetCreditFixture, *QuotaCache) {
	f := &resetCreditFixture{snapshot: QuotaSnapshot{Provider: Codex, Status: "available", AuthMode: "subscription", AccountKey: "fixture-account", Windows: []QuotaWindow{{UsedPercent: 90, WindowMinutes: 300}}, ResetCredits: &ResetCreditsSummary{AvailableCount: 1, Credits: []ResetCredit{{ID: "fixture-credit", ResetType: "codexRateLimits", Status: "available"}}}}}
	cache := NewQuotaCache(func(ctx context.Context, _ ID) (QuotaSnapshot, error) { return f.ReadResetCredits(ctx) })
	return NewResetCreditService(f, cache), f, cache
}
func TestResetCreditServiceDeduplicatesAndRefreshesWithoutQuotaThrottle(t *testing.T) {
	service, f, cache := resetServiceFixture()
	ctx := context.Background()
	cache.Read(ctx, Codex, false)
	view, err := service.Read(ctx)
	if err != nil || view.OfferToken == "" {
		t.Fatal(view, err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, e := service.Consume(ctx, view.OfferToken, "fixture-credit")
			if e != nil || r.Outcome != "reset" {
				t.Error(r, e)
			}
		}()
	}
	wg.Wait()
	if f.calls != 1 {
		t.Fatal("duplicate consume", f.calls)
	}
	q := cache.Read(ctx, Codex, false)
	if q.Windows[0].UsedPercent != 0 || q.ResetCredits.AvailableCount != 0 {
		t.Fatal("stale cached quota", q)
	}
	if _, err = service.Consume(ctx, view.OfferToken, "other-credit"); err == nil {
		t.Fatal("changed selection accepted")
	}
}
func TestResetCreditUnknownKeepsAttemptWhenCardDisappearsAndDetailsReopen(t *testing.T) {
	service, f, _ := resetServiceFixture()
	ctx := context.Background()
	view, _ := service.Read(ctx)
	f.outcome = "unknown"
	first, err := service.Consume(ctx, view.OfferToken, "fixture-credit")
	if err != nil || first.Outcome != "unknown" {
		t.Fatal(first, err)
	}
	reopened, err := service.Read(ctx)
	if err != nil || !reopened.Pending || reopened.OfferToken != view.OfferToken || reopened.PendingCreditID != "fixture-credit" {
		t.Fatal(reopened, err)
	}
	f.outcome = "alreadyRedeemed"
	second, err := service.Consume(ctx, reopened.OfferToken, reopened.PendingCreditID)
	if err != nil || second.Outcome != "alreadyRedeemed" || f.keys[0] != f.keys[1] || f.ids[0] != f.ids[1] {
		t.Fatal(second, err, f.keys)
	}
}
func TestResetCreditSuccessSurvivesRefreshFailureAndNewLifecycleRejectsOldOffer(t *testing.T) {
	service, f, cache := resetServiceFixture()
	ctx := context.Background()
	view, _ := service.Read(ctx)
	f.refreshFail = true
	result, err := service.Consume(ctx, view.OfferToken, "fixture-credit")
	if err != nil || result.Outcome != "reset" || result.Snapshot != nil {
		t.Fatal(result, err)
	}
	again, err := service.Consume(ctx, view.OfferToken, "fixture-credit")
	if err != nil || again.Outcome != "reset" || f.calls != 1 {
		t.Fatal(again, err)
	}
	restarted := NewResetCreditService(f, cache)
	if _, err = restarted.Consume(ctx, view.OfferToken, "fixture-credit"); err == nil {
		t.Fatal("old offer accepted")
	}
}
func TestResetCreditOfferRejectsUnavailableUnknownExpiredAndChangedAccount(t *testing.T) {
	for _, mode := range []string{"unknown-type", "unknown-status", "expired", "account-changed", "missing-account"} {
		t.Run(mode, func(t *testing.T) {
			service, f, _ := resetServiceFixture()
			switch mode {
			case "unknown-type":
				f.snapshot.ResetCredits.Credits[0].ResetType = "unknown"
			case "unknown-status":
				f.snapshot.ResetCredits.Credits[0].Status = "redeeming"
			case "expired":
				expiry := time.Now().Add(-time.Hour).Unix()
				f.snapshot.ResetCredits.Credits[0].ExpiresAt = &expiry
			case "missing-account":
				f.snapshot.AccountKey = ""
			}
			view, _ := service.Read(context.Background())
			if mode == "account-changed" {
				f.snapshot.AccountKey = "other-account"
			}
			if _, err := service.Consume(context.Background(), view.OfferToken, "fixture-credit"); err == nil {
				t.Fatal("invalid offer accepted")
			}
			if f.calls != 0 {
				t.Fatal("consumed invalid offer")
			}
		})
	}
}

func TestQuotaMutationSerializesAgainstOldRead(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	cache := NewQuotaCache(func(context.Context, ID) (QuotaSnapshot, error) {
		close(entered)
		<-release
		return QuotaSnapshot{Status: "available", Windows: []QuotaWindow{{UsedPercent: 99}}}, nil
	})
	oldDone := make(chan struct{})
	go func() { cache.Read(context.Background(), Codex, false); close(oldDone) }()
	<-entered
	mutationDone := make(chan struct{})
	go func() {
		cache.Refresh(context.Background(), Codex, func(context.Context) (QuotaSnapshot, error) {
			return QuotaSnapshot{Status: "available", Windows: []QuotaWindow{{UsedPercent: 0}}}, nil
		})
		close(mutationDone)
	}()
	close(release)
	<-oldDone
	<-mutationDone
	if q := cache.Read(context.Background(), Codex, false); q.Windows[0].UsedPercent != 0 {
		t.Fatal("old read overwrote mutation", q)
	}
}

func TestCompletedResetReplayReadsCurrentQuotaInsteadOfReturningOldAccountSnapshot(t *testing.T) {
	service, f, _ := resetServiceFixture()
	ctx := context.Background()
	view, _ := service.Read(ctx)
	if _, err := service.Consume(ctx, view.OfferToken, "fixture-credit"); err != nil {
		t.Fatal(err)
	}
	f.snapshot.Windows[0].UsedPercent = 23
	current, err := service.Consume(ctx, view.OfferToken, "fixture-credit")
	if err != nil || current.Snapshot == nil || current.Snapshot.Windows[0].UsedPercent != 23 || f.calls != 1 {
		t.Fatal("replayed stale snapshot", current, err)
	}
	f.snapshot.AccountKey = "other-account"
	changed, err := service.Consume(ctx, view.OfferToken, "fixture-credit")
	if err != nil || changed.Outcome != "reset" || changed.Snapshot != nil || f.calls != 1 {
		t.Fatal("replayed previous account quota", changed, err)
	}
}
