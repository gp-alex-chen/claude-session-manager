// Package reviewtool defines the narrow contract shared by native tools and
// the local CLI. Neither transport accepts targets, paths or session IDs.
package reviewtool

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"
)

type Request struct {
	Feedback    string `json:"feedback,omitempty"`
	Instruction string `json:"instruction,omitempty"`
	ResendOf    string `json:"resendOf,omitempty"`
}

type Result struct {
	Status     string `json:"status"`
	Message    string `json:"message"`
	TargetName string `json:"targetName,omitempty"`
	TaskID     string `json:"taskId,omitempty"`
}

// The transport supplies the verified source and a live guard, never the model.
type Submit func(ctx context.Context, child string, req Request, check func() error) Result

const MaxRequest = 128 << 10

func Parse(data []byte) (Request, error) {
	data = bytes.TrimSpace(bytes.TrimPrefix(data, []byte("\xef\xbb\xbf")))
	var fields map[string]*string
	if len(data) > MaxRequest || !utf8.Valid(data) || json.Unmarshal(data, &fields) != nil || fields == nil {
		return Request{}, errors.New("请提供 UTF-8 JSON 对象")
	}
	var req Request
	for name, value := range fields {
		if value == nil || strings.IndexByte(*value, 0) >= 0 {
			return Request{}, errors.New("反馈参数必须是有效文本")
		}
		switch name {
		case "feedback":
			req.Feedback = strings.TrimSpace(*value)
		case "instruction":
			req.Instruction = strings.TrimSpace(*value)
		case "resendOf":
			if len(*value) != 36 {
				return Request{}, errors.New("再次发送需提供上次已接收的 taskId")
			}
			req.ResendOf = *value
		default:
			return Request{}, errors.New("仅支持 feedback、instruction 和 resendOf，原会话与报告由 TheOne 确定")
		}
	}
	if len(req.Feedback) > 64<<10 || len(req.Instruction) > 4<<10 {
		return Request{}, errors.New("反馈最多 64 KiB，处理要求最多 4 KiB")
	}
	return req, nil
}
