package codex

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/rpc"
)

type codexQuotaBucket struct {
	Name      string            `json:"limitName"`
	Plan      string            `json:"planType"`
	Primary   *codexQuotaWindow `json:"primary"`
	Secondary *codexQuotaWindow `json:"secondary"`
}
type codexQuotaWindow struct {
	Used    *float64 `json:"usedPercent"`
	Minutes *int64   `json:"windowDurationMins"`
	Reset   *int64   `json:"resetsAt"`
}

func (c *RPC) AccountQuota(parent context.Context) (provider.QuotaSnapshot, error) {
	return c.accountQuota(parent, false)
}
func (c *RPC) accountQuota(parent context.Context, details bool) (provider.QuotaSnapshot, error) {
	return withCodexSession(c, parent, 15*time.Second, codexMetadataClientName, func(_ context.Context, rpc *rpc.Session) (provider.QuotaSnapshot, error) {
		return c.readAccountQuota(rpc, details)
	})
}

func (c *RPC) readAccountQuota(r *rpc.Session, details bool) (provider.QuotaSnapshot, error) {
	var err error
	var responseAccount struct {
		Account          json.RawMessage `json:"account"`
		WorkspaceRouting *struct {
			ChatGPTAccountID string `json:"chatgptAccountId"`
			BackendOrigin    string `json:"backendOrigin"`
		} `json:"workspaceRouting"`
	}
	if err = r.Call("account/read", map[string]bool{"refreshToken": false}, &responseAccount); err != nil {
		return provider.QuotaSnapshot{}, err
	}
	if len(responseAccount.Account) == 0 {
		return provider.QuotaSnapshot{}, errors.New("Codex 未返回账户状态")
	}
	var account *struct {
		Type     string
		PlanType string `json:"planType"`
	}
	if err = json.Unmarshal(responseAccount.Account, &account); err != nil {
		return provider.QuotaSnapshot{}, err
	}
	q := provider.QuotaSnapshot{Status: "available", Windows: []provider.QuotaWindow{}}
	if account == nil {
		q.Status = "signed_out"
		q.Message = "Codex 尚未登录"
		return q, nil
	}
	if account.Type != "chatgpt" {
		q.Status = "unsupported"
		q.Message = "当前登录方式不提供订阅额度"
		if account.Type == "apiKey" {
			q.AuthMode = "api"
			q.Message = "当前使用 API 方式，自动额度查询已暂停；切换订阅登录后请手动刷新"
		}
		return q, nil
	}
	q.AuthMode = "subscription"
	q.Plan = account.PlanType
	var response struct {
		Legacy       *codexQuotaBucket             `json:"rateLimits"`
		Buckets      map[string]*codexQuotaBucket  `json:"rateLimitsByLimitId"`
		ResetCredits *provider.ResetCreditsSummary `json:"rateLimitResetCredits"`
		AccountID    string                        `json:"accountId"`
	}
	if err = r.Call("account/rateLimits/read", map[string]any{"excludeResetCreditDetails": !details}, &response); err != nil {
		return q, err
	}
	q.ResetCredits = response.ResetCredits
	if q.ResetCredits != nil && q.ResetCredits.AvailableCount < 0 {
		return q, errors.New("无效的重置卡数量")
	}
	// Keep account binding private and in memory; never return account IDs to the renderer.
	accountID, origin := response.AccountID, ""
	consistent := true
	if routing := responseAccount.WorkspaceRouting; routing != nil {
		origin = routing.BackendOrigin
		if routing.ChatGPTAccountID != "" {
			consistent = accountID == "" || accountID == routing.ChatGPTAccountID
			accountID = routing.ChatGPTAccountID
		}
	}
	if accountID != "" && consistent {
		q.AccountKey = fmt.Sprintf("%x", sha256.Sum256([]byte(accountID+"\x00"+origin)))
	}
	buckets := response.Buckets
	if len(buckets) == 0 && response.Legacy != nil {
		buckets = map[string]*codexQuotaBucket{"codex": response.Legacy}
	}
	if buckets["codex"] == nil && response.Legacy != nil {
		buckets["codex"] = response.Legacy
	}
	keys := make([]string, 0, len(buckets))
	for key := range buckets {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		bucket := buckets[key]
		if bucket == nil {
			continue
		}
		for i, w := range []*codexQuotaWindow{bucket.Primary, bucket.Secondary} {
			if w == nil || w.Used == nil || w.Minutes == nil {
				continue
			}
			if math.IsNaN(*w.Used) || math.IsInf(*w.Used, 0) || *w.Used < 0 || *w.Used > 100 || *w.Minutes <= 0 {
				return q, errors.New("无效的 Codex 额度响应")
			}
			label := fmt.Sprintf("%d 分钟", *w.Minutes)
			if *w.Minutes == 300 {
				label = "5 小时"
			} else if *w.Minutes == 10080 {
				label = "周"
			}
			scope := ""
			if key != "codex" {
				scope = bucket.Name
				if scope == "" {
					scope = key
				}
			}
			row := provider.QuotaWindow{ID: fmt.Sprintf("%s:%d", key, i), Label: label, UsedPercent: *w.Used, WindowMinutes: *w.Minutes, Scope: scope}
			if scope != "" {
				row.Label = scope + " · " + label
			}
			if w.Reset != nil {
				row.ResetsAt = *w.Reset
			}
			q.Windows = append(q.Windows, row)
		}
	}
	if len(q.Windows) == 0 && (!details || q.ResetCredits == nil) {
		return q, errors.New("Codex 未返回可读取的订阅额度")
	}
	return q, nil
}
