package provider

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider/rpc"
)

type ReviewModel struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Efforts []string `json:"efforts"`
	// Only exact variants returned by the native catalog may be selected.
	EffortModels map[string]string `json:"effortModels,omitempty"`
}
type ReviewModelSource interface {
	ListReviewModels(context.Context) ([]ReviewModel, error)
}

func (p *CodexAdapter) ListReviewModels(ctx context.Context) ([]ReviewModel, error) {
	source, ok := p.History.(ReviewModelSource)
	if !ok {
		return nil, errors.New("Codex 模型列表暂不可用")
	}
	return source.ListReviewModels(ctx)
}
func (c *CodexRPC) ListReviewModels(parent context.Context) ([]ReviewModel, error) {
	return withCodexSession(c, parent, 15*time.Second, codexMetadataClientName, func(_ context.Context, rpc *rpc.Session) ([]ReviewModel, error) {
		return readCodexReviewModels(rpc)
	})
}

func readCodexReviewModels(r *rpc.Session) ([]ReviewModel, error) {
	out := []ReviewModel{}
	cursor := ""
	seenCursor := map[string]bool{}
	seen := map[string]bool{}
	allowed := map[string]bool{"none": true, "minimal": true, "low": true, "medium": true, "high": true, "xhigh": true}
	for page := 0; page < 20; page++ {
		params := map[string]any{"limit": 100, "includeHidden": false}
		if cursor != "" {
			params["cursor"] = cursor
		}
		var response struct {
			Data *[]struct {
				ID          string `json:"id"`
				Model       string `json:"model"`
				DisplayName string `json:"displayName"`
				Hidden      bool   `json:"hidden"`
				Efforts     []struct {
					Effort string `json:"reasoningEffort"`
				} `json:"supportedReasoningEfforts"`
			} `json:"data"`
			NextCursor *string `json:"nextCursor"`
		}
		if err := r.Call("model/list", params, &response); err != nil {
			return nil, err
		}
		if response.Data == nil {
			return nil, errors.New("Codex 模型列表缺少 data")
		}
		if len(*response.Data) > 1000 {
			return nil, errors.New("Codex 单页模型列表超过限制")
		}
		for _, v := range *response.Data {
			id := v.Model
			if id == "" {
				id = v.ID
			}
			if v.Hidden || seen[id] || !validReviewModelID(id) {
				continue
			}
			seen[id] = true
			name := strings.TrimSpace(v.DisplayName)
			if name == "" {
				name = id
			}
			levels := []string{}
			used := map[string]bool{}
			for _, level := range v.Efforts {
				if allowed[level.Effort] && !used[level.Effort] {
					levels = append(levels, level.Effort)
					used[level.Effort] = true
				}
			}
			out = append(out, ReviewModel{ID: id, Name: name, Efforts: levels})
			if len(out) > 2000 {
				return nil, errors.New("Codex 模型列表超过条目限制")
			}
		}
		if response.NextCursor == nil || *response.NextCursor == "" {
			return out, nil
		}
		cursor = *response.NextCursor
		if seenCursor[cursor] {
			return nil, errors.New("Codex 模型列表分页循环")
		}
		seenCursor[cursor] = true
	}
	return nil, errors.New("Codex 模型列表超过分页上限")
}

func validReviewModelID(id string) bool {
	return strings.TrimSpace(id) != "" && len(id) <= 160 && !strings.HasPrefix(id, "-") && !strings.ContainsAny(id, "\x00\r\n")
}
