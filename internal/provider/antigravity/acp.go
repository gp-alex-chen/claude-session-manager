package antigravity

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unicode"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/rpc"
)

// ACP only discovers public metadata. It never creates, loads,
// prompts, authenticates or mutates a session, and grants no client tools.
type ACP struct {
	Open func(context.Context) (io.ReadWriteCloser, error)
}

func antigravityACPForExecutable(bin string) *ACP {
	return &ACP{Open: func(ctx context.Context) (io.ReadWriteCloser, error) { return openAntigravityACPProcess(ctx, bin) }}
}

func openAntigravityACPProcess(ctx context.Context, bin string) (io.ReadWriteCloser, error) {
	cmd := exec.CommandContext(ctx, bin, "acp", "--stdio")
	cmd.Env = append(os.Environ(), antigravityDisableAutoUpdateEnv)
	cmd.Stderr = io.Discard
	conn, err := rpc.StartProcess(cmd)
	if err != nil {
		return nil, err
	}
	return conn, nil
}

func (c *ACP) ListSessions(parent context.Context) ([]provider.Session, error) {
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(parent, antigravityHistoryTimeout)
	defer cancel()
	conn, err := c.Open(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	r := rpc.NewSession(ctx, conn, rpc.SessionOptions{Protocol: "Antigravity ACP", JSONRPC: true})
	if err := initializeAntigravityACP(ctx, r); err != nil {
		return nil, err
	}
	return listAntigravityACPSessions(ctx, r)
}

func initializeAntigravityACP(ctx context.Context, r *rpc.Session) error {
	var init struct {
		ProtocolVersion   int `json:"protocolVersion"`
		AgentCapabilities struct {
			SessionCapabilities struct {
				List json.RawMessage `json:"list"`
			} `json:"sessionCapabilities"`
		} `json:"agentCapabilities"`
	}
	if err := r.CallContext(ctx, "initialize", map[string]any{"protocolVersion": 1, "clientCapabilities": map[string]any{}, "clientInfo": map[string]string{"name": "TheOne", "version": "1"}}, &init); err != nil {
		return err
	}
	if init.ProtocolVersion != 1 || len(init.AgentCapabilities.SessionCapabilities.List) == 0 || string(init.AgentCapabilities.SessionCapabilities.List) == "null" {
		return errors.New("Antigravity CLI 未提供 ACP v1 会话列表能力")
	}
	var capability map[string]json.RawMessage
	if err := json.Unmarshal(init.AgentCapabilities.SessionCapabilities.List, &capability); err != nil || capability == nil {
		return errors.New("Antigravity ACP 会话列表能力格式无效")
	}
	return nil
}

func listAntigravityACPSessions(ctx context.Context, r *rpc.Session) ([]provider.Session, error) {
	out := []provider.Session{}
	cursor := ""
	cursors := map[string]bool{}
	ids := map[string]string{}
	rows := 0
	for page := 0; page < 1000; page++ {
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		var response struct {
			Sessions *[]struct {
				SessionID             string `json:"sessionId"`
				Cwd, Title, UpdatedAt string
			} `json:"sessions"`
			NextCursor *string `json:"nextCursor"`
		}
		if err := r.CallContext(ctx, "session/list", params, &response); err != nil {
			return nil, err
		}
		if response.Sessions == nil {
			return nil, errors.New("Antigravity ACP 返回缺少 sessions 数组")
		}
		rows += len(*response.Sessions)
		if rows > 100000 {
			return nil, errors.New("Antigravity ACP 会话记录数量超过上限")
		}
		for _, item := range *response.Sessions {
			if !provider.ValidUUID(item.SessionID) {
				continue
			}
			dir, err := normalizeAntigravityDirectory(item.Cwd)
			if err != nil {
				continue
			}
			if previous, ok := ids[item.SessionID]; ok {
				if !strings.EqualFold(previous, dir) {
					return nil, errors.New("Antigravity ACP 同一会话返回了冲突目录")
				}
				continue
			}
			// updatedAt is optional display metadata, not identity evidence.
			updated, _ := time.Parse(time.RFC3339Nano, item.UpdatedAt)
			ids[item.SessionID] = dir
			name := antigravityTitle(item.Title)
			if name == "" {
				name = "Antigravity · " + item.SessionID[:8]
			}
			out = append(out, provider.Session{Ref: provider.SessionRef{Provider: provider.Antigravity, ID: item.SessionID}, Dir: dir, Name: name, Time: updated})
			if len(out) > 100000 {
				return nil, errors.New("Antigravity ACP 会话数量超过上限")
			}
		}
		if response.NextCursor == nil || *response.NextCursor == "" {
			return out, nil
		}
		cursor = *response.NextCursor
		if cursors[cursor] {
			return nil, errors.New("Antigravity ACP 返回了重复分页标记")
		}
		cursors[cursor] = true
	}
	return nil, errors.New("Antigravity ACP 分页超过上限")
}

func normalizeAntigravityDirectory(raw string) (string, error) {
	if strings.IndexFunc(raw, unicode.IsControl) >= 0 {
		return "", errors.New("invalid Antigravity directory")
	}
	path := strings.TrimSpace(raw)
	if len(path) >= 4 && path[0] == '/' && path[2] == ':' && (path[3] == '/' || path[3] == '\\') && ((path[1] >= 'a' && path[1] <= 'z') || (path[1] >= 'A' && path[1] <= 'Z')) {
		path = path[1:]
	}
	if strings.HasPrefix(path, "///") || strings.HasPrefix(path, `\\\`) {
		return "", errors.New("invalid Antigravity directory prefix")
	}
	path = filepath.Clean(filepath.FromSlash(path))
	if !filepath.IsAbs(path) || filepath.VolumeName(path) == "" {
		return "", errors.New("Antigravity cwd is not an absolute Windows path")
	}
	return path, nil
}

func antigravityTitle(value string) string {
	value = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, value))
	runes := []rune(value)
	if len(runes) > 120 {
		value = string(runes[:120])
	}
	return value
}
