package codex

import (
	"context"
	"errors"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/rpc"
)

func (c *RPC) ReadResetCredits(ctx context.Context) (provider.QuotaSnapshot, error) {
	return c.accountQuota(ctx, true)
}
func (c *RPC) RedeemResetCredit(parent context.Context, accountKey, creditID, key string, retry bool) (provider.ResetCreditRedemption, error) {
	if accountKey == "" || key == "" {
		return provider.ResetCreditRedemption{}, errors.New("无效的重置卡请求")
	}
	result, err := withCodexSession(c, parent, 30*time.Second, codexMetadataClientName, func(ctx context.Context, rpc *rpc.Session) (provider.ResetCreditRedemption, error) {
		return c.redeemResetCreditInSession(ctx, rpc, accountKey, creditID, key, retry)
	})
	var startErr *codexSessionStartError
	if errors.As(err, &startErr) {
		if startErr.initializing {
			return provider.ResetCreditRedemption{}, errors.New("Codex 初始化失败")
		}
		return provider.ResetCreditRedemption{}, errors.New("无法连接 Codex，请重新打开详情")
	}
	return result, err
}

func (c *RPC) redeemResetCreditInSession(ctx context.Context, rpc *rpc.Session, accountKey, creditID, key string, retry bool) (provider.ResetCreditRedemption, error) {
	before, err := c.readAccountQuota(rpc, true)
	if err != nil {
		return provider.ResetCreditRedemption{}, errors.New("使用前读取账户失败，请刷新详情")
	}
	if before.Status != "available" || before.AccountKey == "" || before.AccountKey != accountKey {
		return provider.ResetCreditRedemption{}, errors.New("Codex 账户已变化，请重新打开详情后确认")
	}
	if !retry && !provider.ValidResetCredit(before.ResetCredits, creditID, time.Now()) {
		return provider.ResetCreditRedemption{}, errors.New("所选重置卡已不可用，请刷新详情")
	}
	if ctx.Err() != nil {
		return provider.ResetCreditRedemption{}, ctx.Err()
	}
	params := map[string]any{"idempotencyKey": key}
	if creditID != "" {
		params["creditId"] = creditID
	}
	var response struct {
		Outcome string `json:"outcome"`
	}
	// No automatic retry: a failed write/response may already have consumed the card.
	if err = rpc.Call("account/rateLimitResetCredit/consume", params, &response); err != nil {
		return provider.ResetCreditRedemption{Outcome: "unknown", Message: "使用结果未知，请核对上次请求；不会自动重试。"}, nil
	}
	result := provider.ResetCreditRedemption{Outcome: response.Outcome}
	switch response.Outcome {
	case "reset":
		result.Message = "重置卡已使用，额度已重置。"
	case "alreadyRedeemed":
		result.Message = "已确认上次重置成功，没有重复消耗卡片。"
	case "nothingToReset":
		result.Message = "当前没有可重置的额度窗口。"
	case "noCredit":
		result.Message = "当前没有可用重置卡。"
	default:
		return provider.ResetCreditRedemption{Outcome: "unknown", Message: "Codex 返回了未知结果，请核对上次请求。"}, nil
	}
	after, err := c.readAccountQuota(rpc, true)
	if err == nil && after.AccountKey == accountKey {
		after.Provider = provider.Codex
		result.Snapshot = &after
	} else {
		result.Message += " 最新额度读取失败，请手动刷新；不要重复使用。"
	}
	return result, nil
}
