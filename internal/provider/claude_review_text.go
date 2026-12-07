package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"time"
)

func ReadClaudeReviewText(parent context.Context, lookPath func(string) (string, error), id, dir string) (ReviewText, error) {
	if !uuidPattern.MatchString(id) {
		return ReviewText{}, errors.New("Claude 会话标识无效")
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	node, err := lookPath("node")
	if err != nil {
		return ReviewText{}, errors.New("读取 Claude 回复需要 Node.js")
	}
	payload, _ := json.Marshal(map[string]string{"operation": "read", "sessionId": id, "dir": dir})
	cmd := exec.CommandContext(ctx, node, "-", string(payload))
	configureRPCProcess(cmd)
	cmd.Stdin = bytes.NewReader(claudeRenameHelper)
	var output bytes.Buffer
	// A Write-only bounded sink cannot be bypassed by bytes.Buffer.ReadFrom.
	sink := &reviewTextSink{writer: &output, remaining: 256 << 10}
	cmd.Stdout = sink
	cmd.Stderr = io.Discard
	if err = cmd.Run(); err != nil {
		return ReviewText{}, fmt.Errorf("读取 Claude 最近回复失败: %w", err)
	}
	var result ReviewText
	if json.Unmarshal(output.Bytes(), &result) != nil || result.Text == "" || len(result.Text) > 32<<10 {
		return ReviewText{}, errors.New("Claude 返回的回复格式无效")
	}
	return result, nil
}

type reviewTextSink struct {
	writer    io.Writer
	remaining int
}

func (s *reviewTextSink) Write(data []byte) (int, error) {
	if len(data) > s.remaining {
		return 0, errors.New("会话内容超过读取上限")
	}
	n, err := s.writer.Write(data)
	s.remaining -= n
	return n, err
}
