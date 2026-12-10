package antigravity

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

func (p *Adapter) ListReviewModels(parent context.Context) ([]provider.ReviewModel, error) {
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	bin, err := p.resolveExecutable()
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, bin, "models")
	winproc.ConfigureHidden(cmd)
	cmd.Dir = os.TempDir()
	cmd.Env = append(os.Environ(), "NO_COLOR=1", antigravityDisableAutoUpdateEnv)
	output := provider.NewBoundedBuffer(1<<20, "模型列表输出超过限制")
	cmd.Stdout = output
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

func parseAntigravityReviewModels(data []byte) ([]provider.ReviewModel, error) {
	if len(data) > 1<<20 {
		return nil, errors.New("模型列表输出超过限制")
	}
	out := []provider.ReviewModel{}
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
			out = append(out, provider.ReviewModel{ID: id, Name: nameBase, Efforts: []string{}, EffortModels: map[string]string{}})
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
