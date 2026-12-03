package provider

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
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

func (*ClaudeAdapter) ListReviewModels(context.Context) ([]ReviewModel, error) {
	// Stable CLI aliases avoid pinning a version that may not exist on the user's
	// provider. Keep effort choices conservative across alias resolutions.
	return []ReviewModel{
		{ID: "opus", Name: "Claude Opus", Efforts: []string{"low", "medium", "high"}},
		{ID: "sonnet", Name: "Claude Sonnet", Efforts: []string{"low", "medium", "high"}},
		{ID: "haiku", Name: "Claude Haiku", Efforts: []string{}},
	}, nil
}
func (p *CodexAdapter) ListReviewModels(ctx context.Context) ([]ReviewModel, error) {
	source, ok := p.History.(ReviewModelSource)
	if !ok {
		return nil, errors.New("Codex 模型列表暂不可用")
	}
	return source.ListReviewModels(ctx)
}
func (c *CodexRPC) ListReviewModels(parent context.Context) ([]ReviewModel, error) {
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	conn, err := c.Open(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	r := newMetadataRPCSession(ctx, conn)
	var init map[string]any
	if err = r.call("initialize", map[string]any{"clientInfo": map[string]string{"name": "claude_codex_session_manager", "version": "1"}}, &init); err != nil {
		return nil, err
	}
	if _, err = conn.Write([]byte("{\"method\":\"initialized\"}\n")); err != nil {
		return nil, err
	}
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
		if err = r.call("model/list", params, &response); err != nil {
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

type reviewModelOutput struct{ bytes.Buffer }

func (b *reviewModelOutput) Write(data []byte) (int, error) {
	if b.Len()+len(data) > 1<<20 {
		return 0, errors.New("模型列表输出超过限制")
	}
	return b.Buffer.Write(data)
}
func (p *AntigravityAdapter) ListReviewModels(parent context.Context) ([]ReviewModel, error) {
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	bin, err := p.resolveExecutable()
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, bin, "models")
	configureRPCProcess(cmd)
	cmd.Dir = os.TempDir()
	cmd.Env = append(os.Environ(), "NO_COLOR=1", antigravityDisableAutoUpdateEnv)
	var output reviewModelOutput
	cmd.Stdout = &output
	cmd.Stderr = io.Discard
	if err = cmd.Run(); err != nil {
		return nil, fmt.Errorf("读取 Antigravity 模型列表失败: %w", err)
	}
	return parseAntigravityReviewModels(output.Bytes())
}

var modelANSI = regexp.MustCompile("\x1b\\[[0-?]*[ -/]*[@-~]")
var agModelSlug = regexp.MustCompile(`^[a-z0-9][a-z0-9._:/-]{1,159}$`)
var agModelBudget = regexp.MustCompile(`-(low|medium|high|xhigh|max)$`)
var agModelBudgetLabel = regexp.MustCompile(`(?i)\s*\((low|medium|high|xhigh|max)\)\s*$`)

func parseAntigravityReviewModels(data []byte) ([]ReviewModel, error) {
	if len(data) > 1<<20 {
		return nil, errors.New("模型列表输出超过限制")
	}
	out := []ReviewModel{}
	byGroup := map[string]int{}
	seen := map[string]bool{}
	for _, line := range strings.Split(modelANSI.ReplaceAllString(string(data), ""), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 || !agModelSlug.MatchString(fields[0]) {
			continue
		}
		id := fields[0]
		if id == "model" || id == "models" || id == "id" || seen[id] {
			continue
		}
		seen[id] = true
		name := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), id))
		if name == "" {
			continue
		}
		budget := agModelBudget.FindStringSubmatch(id)
		group, nameBase := id, name
		if len(budget) == 2 && agModelBudgetLabel.MatchString(name) {
			group = strings.TrimSuffix(id, budget[0])
			nameBase = agModelBudgetLabel.ReplaceAllString(name, "")
		} else {
			budget = nil
		}
		// Only group variants when their native display names agree as well.
		group += "\x00" + nameBase
		index, exists := byGroup[group]
		if !exists {
			index = len(out)
			byGroup[group] = index
			out = append(out, ReviewModel{ID: id, Name: nameBase, Efforts: []string{}, EffortModels: map[string]string{}})
		}
		if len(budget) == 2 {
			out[index].EffortModels[budget[1]] = id
		}
	}
	for i := range out {
		for _, level := range []string{"low", "medium", "high", "xhigh", "max"} {
			if out[i].EffortModels[level] != "" {
				out[i].Efforts = append(out[i].Efforts, level)
			}
		}
	}
	if len(out) == 0 {
		return nil, errors.New("未能识别 Antigravity 模型列表，请检查 CLI 登录状态后重试")
	}
	return out, nil
}
