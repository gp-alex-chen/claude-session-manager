package claude

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
)

//go:embed claude_rename_helper.cjs
var claudeRenameHelper []byte

const claudeHelperOutputLimit = 1 << 20

type claudeHelperStage uint8

const (
	claudeHelperLookup claudeHelperStage = iota
	claudeHelperEncode
	claudeHelperRun
	claudeHelperDecode
)

// Keep the failed stage and the original process error separate: each public
// operation has its own actionable diagnostics and confirmation requirements.
type claudeHelperError struct {
	stage      claudeHelperStage
	err        error
	contextErr error
}

func (e *claudeHelperError) Error() string { return e.err.Error() }
func (e *claudeHelperError) Unwrap() error { return e.err }

func runClaudeHelper(parent context.Context, lookPath func(string) (string, error), timeout time.Duration, payload any, stdoutLimit, stderrLimit int, overflowMsg string, out any) (string, *claudeHelperError) {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	node, err := lookPath("node")
	if err != nil {
		return "", &claudeHelperError{stage: claudeHelperLookup, err: err}
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return "", &claudeHelperError{stage: claudeHelperEncode, err: err}
	}
	cmd := exec.CommandContext(ctx, node, "-", string(data))
	winproc.ConfigureHidden(cmd)
	cmd.Stdin = bytes.NewReader(claudeRenameHelper)
	stdout := provider.NewBoundedBuffer(stdoutLimit, overflowMsg)
	cmd.Stdout = stdout
	stderr := provider.NewBoundedBuffer(stderrLimit, overflowMsg)
	if stderrLimit > 0 {
		cmd.Stderr = stderr
	} else {
		cmd.Stderr = io.Discard
	}
	err = cmd.Run()
	message := strings.TrimSpace(stderr.String())
	if err != nil {
		return message, &claudeHelperError{stage: claudeHelperRun, err: err, contextErr: ctx.Err()}
	}
	if err := json.Unmarshal(stdout.Bytes(), out); err != nil {
		return message, &claudeHelperError{stage: claudeHelperDecode, err: err}
	}
	return message, nil
}

// Rename calls the bundled official SDK's offline session mutation API.
// Script and arguments travel separately; no shell or model query is started.
func Rename(parent context.Context, lookPath func(string) (string, error), id, name, dir string) error {
	var result struct {
		SessionID string `json:"sessionId"`
		Title     string `json:"title"`
		Renamed   bool   `json:"renamed"`
	}
	payload := map[string]string{"sessionId": id, "title": name, "dir": dir}
	message, failure := runClaudeHelper(parent, lookPath, 15*time.Second, payload, claudeHelperOutputLimit, claudeHelperOutputLimit, "Claude SDK 重命名输出超过限制", &result)
	if failure != nil {
		switch failure.stage {
		case claudeHelperLookup:
			return fmt.Errorf("Claude 原生重命名需要 Node.js 18 或更新版本，请安装并加入 PATH: %w", failure.err)
		case claudeHelperEncode:
			return failure.err
		case claudeHelperRun:
			if failure.contextErr != nil {
				return fmt.Errorf("Claude 重命名超时或取消: %w", failure.contextErr)
			}
			if len(message) > 2048 {
				message = message[:2048]
			}
			return fmt.Errorf("Claude SDK 重命名失败: %v %s", failure.err, message)
		}
	}
	if failure != nil || !result.Renamed || result.SessionID != id || result.Title != name {
		return fmt.Errorf("Claude SDK 未确认目标会话的重命名结果")
	}
	return nil
}
