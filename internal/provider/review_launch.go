package provider

import (
	"errors"
	"fmt"
	"strings"
)

type ReviewLaunch struct {
	Executable string
	Args       []string
}

func ReviewArguments(id ID, base []string, model, effort, prompt, sessionID string) ([]string, error) {
	if len(model) > 160 || strings.HasPrefix(model, "-") || strings.ContainsAny(model, "\x00\r\n") {
		return nil, errors.New("模型ID无效")
	}
	levels := map[string]bool{"": true, "low": true, "medium": true, "high": true, "xhigh": true, "max": true}
	if id == Codex {
		levels = map[string]bool{"": true, "none": true, "minimal": true, "low": true, "medium": true, "high": true, "xhigh": true}
	}
	if id != Claude && id != Codex && id != Antigravity {
		return nil, errors.New("不支持该审核Agent")
	}
	if !levels[effort] {
		return nil, errors.New("不支持该思考等级")
	}
	if strings.TrimSpace(prompt) == "" || len(prompt) > 24<<10 || strings.ContainsRune(prompt, 0) {
		return nil, errors.New("审核内容为空或过长")
	}
	args := append([]string(nil), base...)
	if model != "" {
		args = append(args, "--model", model)
	}
	// Antigravity's catalog can encode the chosen budget in an exact native
	// model slug. Do not add a second override for that same budget.
	if effort != "" && !(id == Antigravity && strings.HasSuffix(model, "-"+effort)) {
		if id == Codex {
			args = append(args, "-c", fmt.Sprintf("model_reasoning_effort=%q", effort))
		} else {
			args = append(args, "--effort", effort)
		}
	}
	if id == Claude {
		if !uuidPattern.MatchString(sessionID) {
			return nil, errors.New("审核会话ID无效")
		}
		args = append(args, "--session-id", sessionID)
	}
	if id == Antigravity {
		args = append(args, "--prompt-interactive")
	}
	// -- stops flags in user text from becoming command-line options.
	if id != Antigravity {
		args = append(args, "--")
	}
	return append(args, prompt), nil
}
