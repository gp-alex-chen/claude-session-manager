package codex

import (
	"context"
	"io"
	"strings"
	"testing"
)

func TestCodexQuotaUsesAccountMethodsAndPrefersBuckets(t *testing.T) {
	f := &rpcFixture{Reader: strings.NewReader(`{"id":1,"result":{}}
{"id":2,"result":{"account":{"type":"chatgpt","planType":"plus"}}}
{"id":3,"result":{"rateLimits":{"primary":{"usedPercent":99,"windowDurationMins":300}},"rateLimitsByLimitId":{"codex":{"primary":{"usedPercent":22,"windowDurationMins":300,"resetsAt":100},"secondary":{"usedPercent":58,"windowDurationMins":10080}},"codex_other":{"limitName":"Other","primary":{"usedPercent":0,"windowDurationMins":60}}}}}
`)}
	c := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
	q, err := c.AccountQuota(context.Background())
	if err != nil || q.Plan != "plus" || len(q.Windows) != 3 || q.Windows[0].UsedPercent != 22 || q.Windows[1].WindowMinutes != 10080 || q.Windows[2].UsedPercent != 0 {
		t.Fatal(q, err)
	}
	if !f.closed {
		t.Fatal("transport not closed")
	}
	for _, m := range f.requests {
		if strings.HasPrefix(m["method"].(string), "thread/") || strings.HasPrefix(m["method"].(string), "turn/") {
			t.Fatal(m)
		}
	}
	if f.requests[2]["params"].(map[string]any)["refreshToken"] != false {
		t.Fatal("forced token refresh")
	}
}

func TestCodexQuotaDoesNotQueryNonSubscriptionAccounts(t *testing.T) {
	for _, account := range []string{`null`, `{"type":"apiKey"}`} {
		f := &rpcFixture{Reader: strings.NewReader("{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{\"account\":" + account + "}}\n")}
		c := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
		q, err := c.AccountQuota(context.Background())
		if err != nil || q.Status == "available" || len(f.requests) != 3 || len(q.Windows) != 0 {
			t.Fatal(q, err, f.requests)
		}
		if (account == `{"type":"apiKey"}`) != (q.AuthMode == "api") {
			t.Fatal("API auth must be explicit", q)
		}
	}
}

func TestCodexQuotaLegacyDefaultSurvivesScopedBuckets(t *testing.T) {
	f := &rpcFixture{Reader: strings.NewReader(`{"id":1,"result":{}}
{"id":2,"result":{"account":{"type":"chatgpt","planType":"plus"}}}
{"id":3,"result":{"rateLimits":{"primary":{"usedPercent":10,"windowDurationMins":300},"secondary":{"usedPercent":20,"windowDurationMins":10080}},"rateLimitsByLimitId":{"other":{"primary":{"usedPercent":30,"windowDurationMins":300}}}}}
`)}
	c := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
	q, err := c.AccountQuota(context.Background())
	if err != nil || len(q.Windows) != 3 || q.Windows[0].Scope != "" || q.Windows[1].Scope != "" || q.Windows[2].Scope == "" {
		t.Fatal(q, err)
	}
}
