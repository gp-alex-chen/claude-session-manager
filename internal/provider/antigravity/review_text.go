package antigravity

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

// ReadReviewText reads only this native conversation's public transcript. It
// does not launch an agent, ask a model to summarize or read other sessions.
func (p *Adapter) ReadReviewText(ctx context.Context, id, _ string) (provider.ReviewText, error) {
	if err := ctx.Err(); err != nil {
		return provider.ReviewText{}, err
	}
	data, err := p.readTranscriptTail(id, 4<<20)
	if os.IsNotExist(err) {
		return provider.ReviewText{}, errors.New("Antigravity 会话日志尚未保存，请在原会话产生回复后重试")
	}
	if err != nil {
		return provider.ReviewText{}, fmt.Errorf("读取 Antigravity 最近回复失败：%w", err)
	}
	result, err := latestAGReviewText(data)
	if err != nil {
		return provider.ReviewText{}, err
	}
	result.SourceID = id + ":" + result.SourceID
	return result, ctx.Err()
}

func latestAGReviewText(data []byte) (provider.ReviewText, error) {
	latest := -1
	text := ""
	for _, line := range bytes.Split(data, []byte{'\n'}) {
		if !utf8.Valid(line) {
			continue
		}
		var step struct {
			Index   int    `json:"step_index"`
			Type    string `json:"type"`
			Source  string `json:"source"`
			Status  string `json:"status"`
			Content string `json:"content"`
		}
		if json.Unmarshal(line, &step) != nil || step.Type != "PLANNER_RESPONSE" || step.Source != "MODEL" || step.Status != "DONE" || strings.TrimSpace(step.Content) == "" {
			continue
		}
		if step.Index >= latest {
			latest, text = step.Index, step.Content
		}
	}
	if latest < 0 {
		return provider.ReviewText{}, errors.New("Antigravity 暂无可读取的已完成回复；请等待原会话回复完成，或添加交付文件")
	}
	truncated := len(text) > 32<<10
	if truncated {
		text = text[:32<<10]
		for !utf8.ValidString(text) {
			text = text[:len(text)-1]
		}
	}
	return provider.ReviewText{Text: text, SourceID: fmt.Sprintf("step:%d", latest), Source: "Antigravity 最近回复", Truncated: truncated}, nil
}

func (p *Adapter) transcriptPath(id string) (string, error) {
	if !provider.ValidUUID(id) {
		return "", errors.New("Antigravity 会话标识无效")
	}
	home := p.config.Getenv("USERPROFILE")
	if !filepath.IsAbs(home) {
		return "", errors.New("无法确定 Antigravity 本地数据目录")
	}
	return filepath.Join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl"), nil
}

// readTranscriptTail uses the documented CLI directory and an already-known
// UUID. The read is bounded; a leading partial JSONL record is discarded.
func (p *Adapter) readTranscriptTail(id string, bound int64) ([]byte, error) {
	path, err := p.transcriptPath(id)
	if err != nil {
		return nil, err
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	st, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, errors.New("Antigravity 会话日志不是普通文件")
	}
	offset := st.Size() - bound
	if offset < 0 {
		offset = 0
	}
	partial := false
	if offset > 0 {
		var previous [1]byte
		if _, err = file.ReadAt(previous[:], offset-1); err != nil {
			return nil, err
		}
		partial = previous[0] != '\n'
	}
	if _, err = file.Seek(offset, io.SeekStart); err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.LimitReader(file, bound))
	if err != nil {
		return nil, err
	}
	if partial {
		_, tail, ok := bytes.Cut(data, []byte{'\n'})
		if !ok {
			return nil, errors.New("最近的会话记录过长，请添加交付文件")
		}
		data = tail
	}
	return data, nil
}
