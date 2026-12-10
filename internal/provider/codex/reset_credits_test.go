package codex

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func resetQuotaFixture(summary string) *rpcFixture {
	return &rpcFixture{Reader: strings.NewReader(`{"id":1,"result":{}}
{"id":2,"result":{"account":{"type":"chatgpt","email":"fixture@example.invalid","planType":"plus"}}}
{"id":3,"result":{"rateLimits":{"primary":{"usedPercent":80,"windowDurationMins":300}},"rateLimitResetCredits":` + summary + `}}
`)}
}

func TestCodexQuotaKeepsResetCreditCountAndOptionalDetails(t *testing.T) {
	for _, summary := range []string{`null`, `{"availableCount":0,"credits":[]}`, `{"availableCount":2,"credits":null}`, `{"availableCount":3,"credits":[{"id":"fixture-credit","resetType":"codexRateLimits","status":"available","grantedAt":100,"expiresAt":200,"title":"Fixture reset","description":"Fixture only"}]}`} {
		f := resetQuotaFixture(summary)
		rpc := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
		q, err := rpc.AccountQuota(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		encoded, _ := json.Marshal(q)
		var wire map[string]json.RawMessage
		json.Unmarshal(encoded, &wire)
		if summary == "null" {
			if string(wire["resetCredits"]) != "" && string(wire["resetCredits"]) != "null" {
				t.Fatal(string(encoded))
			}
			continue
		}
		if string(wire["resetCredits"]) != summary {
			t.Fatalf("lost credit metadata: %s", encoded)
		}
		if f.requests[3]["params"].(map[string]any)["excludeResetCreditDetails"] != true {
			t.Fatal("background poll fetched card details")
		}
	}
}

type failedInitializedFixture struct{ *rpcFixture }

func (f *failedInitializedFixture) Write(p []byte) (int, error) {
	if string(p) == "{\"method\":\"initialized\"}\n" {
		return 0, errors.New("initialized write failure")
	}
	return f.rpcFixture.Write(p)
}

func TestCodexResetCreditSessionStartDiagnostics(t *testing.T) {
	c := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) {
		return nil, errors.New("fixture open failed")
	}}
	if _, err := c.RedeemResetCredit(context.Background(), "account", "credit", "key", false); err == nil || err.Error() != "无法连接 Codex，请重新打开详情" {
		t.Fatal(err)
	}
	for _, failWrite := range []bool{false, true} {
		f := &rpcFixture{Reader: strings.NewReader("{\"id\":1,\"error\":{\"message\":\"fixture\"}}\n")}
		var conn io.ReadWriteCloser = f
		if failWrite {
			f.Reader = strings.NewReader("{\"id\":1,\"result\":{}}\n")
			conn = &failedInitializedFixture{f}
		}
		c.Open = func(context.Context) (io.ReadWriteCloser, error) { return conn, nil }
		if _, err := c.RedeemResetCredit(context.Background(), "account", "credit", "key", false); err == nil || err.Error() != "Codex 初始化失败" || !f.closed {
			t.Fatal(err, f.closed)
		}
		if len(f.requests) != 1 {
			t.Fatal("operation continued after handshake failed", f.requests)
		}
	}
}

func TestQuotaCacheCopiesResetCreditDetails(t *testing.T) {
	f := resetQuotaFixture(`{"availableCount":2,"credits":[{"id":"fixture-credit","resetType":"codexRateLimits","status":"available","grantedAt":100,"expiresAt":200,"title":"Fixture reset","description":"Fixture only"}]}`)
	rpc := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
	cache := provider.NewQuotaCache(func(ctx context.Context, _ provider.ID) (provider.QuotaSnapshot, error) { return rpc.AccountQuota(ctx) })
	q := cache.Read(context.Background(), provider.Codex, false)
	q.ResetCredits.AvailableCount = 99
	q.ResetCredits.Credits[0].Title = "mutated"
	*q.ResetCredits.Credits[0].ExpiresAt = 999
	again := cache.Read(context.Background(), provider.Codex, false)
	if again.ResetCredits.AvailableCount != 2 || again.ResetCredits.Credits[0].Title != "Fixture reset" || *again.ResetCredits.Credits[0].ExpiresAt != 200 {
		t.Fatal("caller mutated cached credit details", again)
	}
}

func resetRPCResponses(account string, count int, outcome string, postFail bool) string {
	summary := fmt.Sprintf(`{"availableCount":%d,"credits":[{"id":"fixture-credit","resetType":"codexRateLimits","status":"available","grantedAt":1}]}`, count)
	prefix := `{"id":1,"result":{}}
{"id":2,"result":{"account":{"type":"chatgpt","planType":"plus"}}}
` + fmt.Sprintf(`{"id":3,"result":{"accountId":%q,"rateLimits":{"primary":{"usedPercent":90,"windowDurationMins":300}},"rateLimitResetCredits":%s}}`, account, summary) + "\n"
	if outcome == "" {
		return prefix
	}
	prefix += fmt.Sprintf(`{"id":4,"result":{"outcome":%q}}`, outcome) + "\n"
	if postFail {
		return prefix + `{"id":5,"error":{"message":"fixture refresh failure"}}` + "\n"
	}
	return prefix + `{"id":5,"result":{"account":{"type":"chatgpt","planType":"plus"}}}
` + fmt.Sprintf(`{"id":6,"result":{"accountId":%q,"rateLimits":{"primary":{"usedPercent":0,"windowDurationMins":300}},"rateLimitResetCredits":{"availableCount":0,"credits":[]}}}`, account) + "\n"
}
func TestCodexResetRPCUsesOfficialMethodsAndKeepsOutcomeSeparateFromRefresh(t *testing.T) {
	for _, outcome := range []string{"reset", "alreadyRedeemed", "nothingToReset", "noCredit", "future-outcome"} {
		t.Run(outcome, func(t *testing.T) {
			f := &rpcFixture{Reader: strings.NewReader(resetRPCResponses("fixture-account", 1, outcome, false))}
			rpc := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
			// Read only the fixture account identity, then use a new fixture connection.
			identity := &rpcFixture{Reader: strings.NewReader(resetRPCResponses("fixture-account", 1, "", false))}
			idRPC := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return identity, nil }}
			q, err := idRPC.ReadResetCredits(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			r, err := rpc.RedeemResetCredit(context.Background(), q.AccountKey, "fixture-credit", "fixture-key", false)
			if err != nil {
				t.Fatal(err)
			}
			want := outcome
			if outcome == "future-outcome" {
				want = "unknown"
			}
			if r.Outcome != want {
				t.Fatal(r)
			}
			request := f.requests[4]
			params := request["params"].(map[string]any)
			if request["method"] != "account/rateLimitResetCredit/consume" || params["creditId"] != "fixture-credit" || params["idempotencyKey"] != "fixture-key" {
				t.Fatal(request)
			}
			if f.requests[3]["params"].(map[string]any)["excludeResetCreditDetails"] != false {
				t.Fatal("details omitted")
			}
			if outcome != "future-outcome" && (r.Snapshot == nil || r.Snapshot.Windows[0].UsedPercent != 0) {
				t.Fatal("did not refresh", r)
			}
			for _, request := range f.requests {
				m := request["method"].(string)
				if strings.HasPrefix(m, "thread/") || strings.HasPrefix(m, "turn/") {
					t.Fatal("model called")
				}
			}
		})
	}
}
func TestCodexResetRPCKnownSuccessDoesNotBecomeUnknownOnRefreshFailure(t *testing.T) {
	id := &rpcFixture{Reader: strings.NewReader(resetRPCResponses("fixture-account", 1, "", false))}
	rpc := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return id, nil }}
	q, _ := rpc.ReadResetCredits(context.Background())
	f := &rpcFixture{Reader: strings.NewReader(resetRPCResponses("fixture-account", 1, "reset", true))}
	rpc.Open = func(context.Context) (io.ReadWriteCloser, error) { return f, nil }
	r, err := rpc.RedeemResetCredit(context.Background(), q.AccountKey, "fixture-credit", "fixture-key", false)
	if err != nil || r.Outcome != "reset" || r.Snapshot != nil || !strings.Contains(r.Message, "读取失败") {
		t.Fatal(r, err)
	}
}
func TestCodexResetRPCRefusesChangedAccountAndRetriesMissingCardWithSameKey(t *testing.T) {
	f := &rpcFixture{Reader: strings.NewReader(resetRPCResponses("fixture-account", 1, "", false))}
	rpc := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
	q, _ := rpc.ReadResetCredits(context.Background())
	changed := &rpcFixture{Reader: strings.NewReader(resetRPCResponses("other-account", 1, "", false))}
	rpc.Open = func(context.Context) (io.ReadWriteCloser, error) { return changed, nil }
	if _, err := rpc.RedeemResetCredit(context.Background(), q.AccountKey, "fixture-credit", "fixture-key", false); err == nil || len(changed.requests) != 4 {
		t.Fatal("changed account consumed", changed.requests, err)
	}
	gone := &rpcFixture{Reader: strings.NewReader(resetRPCResponses("fixture-account", 0, "alreadyRedeemed", false))}
	rpc.Open = func(context.Context) (io.ReadWriteCloser, error) { return gone, nil }
	result, err := rpc.RedeemResetCredit(context.Background(), q.AccountKey, "fixture-credit", "fixture-key", true)
	if err != nil || result.Outcome != "alreadyRedeemed" || gone.requests[4]["params"].(map[string]any)["idempotencyKey"] != "fixture-key" {
		t.Fatal(result, err)
	}
}

func TestResetSummaryMissingCountIsNotZero(t *testing.T) {
	for _, input := range []string{`{}`, `{"credits":[]}`, `{"availableCount":-1}`} {
		f := resetQuotaFixture(input)
		rpc := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
		if _, err := rpc.AccountQuota(context.Background()); err == nil {
			t.Fatal("invalid count accepted", input)
		}
	}
}
