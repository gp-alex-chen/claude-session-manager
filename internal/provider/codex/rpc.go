package codex

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/rpc"
)

// Open is injectable so ordinary tests cannot read real Codex state or start
// a CLI. The shared production provider injects a dedicated WebSocket stream;
// the standalone constructor remains available for isolated stdio fixtures.
type RPC struct {
	Open func(context.Context) (io.ReadWriteCloser, error)
}

func NewRPC(lookPath func(string) (string, error)) *RPC {
	if lookPath == nil {
		lookPath = exec.LookPath
	}
	return &RPC{Open: func(ctx context.Context) (io.ReadWriteCloser, error) {
		bin, err := ResolveExecutable(lookPath)
		if err != nil {
			return nil, err
		}
		return openCodexRPCProcess(ctx, bin, nil)
	}}
}

func openCodexRPCProcess(ctx context.Context, bin string, env []string) (io.ReadWriteCloser, error) {
	cmd := exec.CommandContext(ctx, bin, "app-server", "--listen", "stdio://")
	cmd.Env = env
	cmd.Stderr = io.Discard
	conn, err := rpc.StartProcess(cmd)
	if err != nil {
		return nil, err
	}
	return conn, nil
}

// Native execution avoids leaving cmd/npm child processes behind on timeout.
// Native PATH installs and the layouts shipped by the official npm launcher
// are supported; unknown shims fail explicitly rather than guessing commands.
func ResolveExecutable(lookPath func(string) (string, error)) (string, error) {
	return resolveCodexExecutable(lookPath, os.Getenv)
}

func resolveCodexExecutable(lookPath func(string) (string, error), getenv func(string) string) (string, error) {
	path, err := lookPath("codex")
	if err != nil {
		// The official standalone installer updates User PATH. A GUI that
		// was already running can retain an older process environment.
		candidates := []string{}
		if dir := getenv("CODEX_INSTALL_DIR"); filepath.IsAbs(dir) {
			candidates = append(candidates, filepath.Join(dir, "codex.exe"))
		}
		if dir := getenv("LOCALAPPDATA"); filepath.IsAbs(dir) {
			candidates = append(candidates, filepath.Join(dir, "Programs", "OpenAI", "Codex", "bin", "codex.exe"))
		}
		for _, candidate := range candidates {
			if st, statErr := os.Stat(candidate); statErr == nil && !st.IsDir() {
				return candidate, nil
			}
		}
		return "", fmt.Errorf("未检测到 Codex CLI，已检查当前 PATH 和官方安装目录；安装后请从已更新环境的窗口重新启动 TheOne；自定义安装请确认 CODEX_INSTALL_DIR 或 PATH: %w", err)
	}
	if strings.EqualFold(filepath.Ext(path), ".exe") {
		return path, nil
	}
	arch, target := "x64", "x86_64-pc-windows-msvc"
	if runtime.GOARCH == "arm64" {
		arch, target = "arm64", "aarch64-pc-windows-msvc"
	}
	root := filepath.Join(filepath.Dir(path), "node_modules", "@openai", "codex")
	if real, err := filepath.EvalSymlinks(root); err == nil {
		root = real
	}
	roots := []string{filepath.Join(root, "node_modules", "@openai", "codex-win32-"+arch, "vendor"), filepath.Join(root, "vendor"), filepath.Join(filepath.Dir(root), "codex-win32-"+arch, "vendor")}
	for _, vendor := range roots {
		for _, sub := range []string{"bin", "codex"} {
			candidate := filepath.Join(vendor, target, sub, "codex.exe")
			if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
				return candidate, nil
			}
		}
	}
	return "", errors.New("找到了 Codex 启动脚本，但未找到原生 codex.exe；请检查官方 CLI 安装")
}

const codexMetadataClientName = "claude_codex_session_manager"

func initializeCodexRPC(ctx context.Context, conn io.ReadWriteCloser, rpc *rpc.Session, clientName string) error {
	var result map[string]any
	if err := rpc.CallContext(ctx, "initialize", map[string]any{"clientInfo": map[string]string{"name": clientName, "version": "1"}}, &result); err != nil {
		return err
	}
	_, err := conn.Write([]byte("{\"method\":\"initialized\"}\n"))
	return err
}

// Keep open and handshake failures distinguishable for operations that offer
// different recovery guidance, without changing the underlying diagnostics.
type codexSessionStartError struct {
	initializing bool
	err          error
}

func (e *codexSessionStartError) Error() string { return e.err.Error() }
func (e *codexSessionStartError) Unwrap() error { return e.err }

func (c *RPC) withSession(parent context.Context, timeout time.Duration, clientName string, dropNotifications bool, fn func(context.Context, *rpc.Session) error) error {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	conn, err := c.Open(ctx)
	if err != nil {
		return &codexSessionStartError{err: err}
	}
	defer conn.Close()
	session := rpc.NewSession(ctx, conn, rpc.SessionOptions{Protocol: "Codex", DropNotifications: dropNotifications})
	if err := initializeCodexRPC(ctx, conn, session, clientName); err != nil {
		return &codexSessionStartError{initializing: true, err: err}
	}
	return fn(ctx, session)
}

func withCodexSession[T any](c *RPC, parent context.Context, timeout time.Duration, clientName string, fn func(context.Context, *rpc.Session) (T, error)) (T, error) {
	var result T
	err := c.withSession(parent, timeout, clientName, true, func(ctx context.Context, rpc *rpc.Session) error {
		var err error
		result, err = fn(ctx, rpc)
		return err
	})
	return result, err
}

func (c *RPC) ListSessions(parent context.Context) ([]provider.Session, error) {
	return c.listSessions(parent, false)
}

func (c *RPC) listSessions(parent context.Context, archived bool) ([]provider.Session, error) {
	return c.listSessionHistory(parent, archived, false)
}

// Deletion verification cannot use the navigation filters: a native thread
// excluded from the UI must still count as present.
func (c *RPC) listSessionHistory(parent context.Context, archived, exhaustive bool) ([]provider.Session, error) {
	return withCodexSession(c, parent, 15*time.Second, codexMetadataClientName, func(_ context.Context, rpc *rpc.Session) ([]provider.Session, error) {
		return readCodexSessionHistory(rpc, archived, exhaustive)
	})
}

func readCodexSessionHistory(r *rpc.Session, archived, exhaustive bool) ([]provider.Session, error) {
	var out []provider.Session
	cursor := ""
	seenCursors := map[string]bool{}
	seenIDs := map[string]bool{}
	for page := 0; page < 1000; page++ {
		params := map[string]any{"limit": 100, "archived": archived, "sortKey": "updated_at", "sourceKinds": []string{"cli", "vscode", "appServer"}, "modelProviders": []string{}}
		if exhaustive {
			params["sourceKinds"] = []string{"cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview", "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown"}
		}
		if cursor != "" {
			params["cursor"] = cursor
		}
		var response struct {
			Data *[]struct {
				ID, Cwd, Name, Preview string
				UpdatedAt              int64   `json:"updatedAt"`
				ParentThreadID         *string `json:"parentThreadId"`
				Ephemeral              bool
			} `json:"data"`
			NextCursor *string `json:"nextCursor"`
		}
		if err := r.Call("thread/list", params, &response); err != nil {
			return nil, err
		}
		if response.Data == nil {
			return nil, errors.New("Codex history result has no data array")
		}
		for _, s := range *response.Data {
			ref := provider.SessionRef{Provider: provider.Codex, ID: s.ID}
			if provider.ValidateRef(ref) != nil || seenIDs[s.ID] || (!exhaustive && (s.Ephemeral || s.ParentThreadID != nil || strings.TrimSpace(s.Cwd) == "")) {
				continue
			}
			seenIDs[s.ID] = true
			name := strings.TrimSpace(s.Name)
			if name == "" {
				name = strings.TrimSpace(s.Preview)
			}
			if name == "" {
				name = "Codex · " + s.ID[:8]
			}
			// Keep metadata labels bounded; never render them as HTML.
			runes := []rune(name)
			if len(runes) > 120 {
				name = string(runes[:120]) + "…"
			}
			out = append(out, provider.Session{Ref: ref, Dir: s.Cwd, Name: name, Time: time.Unix(s.UpdatedAt, 0)})
		}
		if response.NextCursor == nil || *response.NextCursor == "" {
			return out, nil
		}
		cursor = *response.NextCursor
		if seenCursors[cursor] {
			return nil, errors.New("Codex history pagination loop")
		}
		seenCursors[cursor] = true
	}
	return nil, errors.New("Codex history exceeded pagination limit")
}

// Rename changes persisted metadata without resuming or starting a model turn.
func (c *RPC) Rename(parent context.Context, id, name string) error {
	if err := provider.ValidateRef(provider.SessionRef{Provider: provider.Codex, ID: id}); err != nil {
		return err
	}
	var err error
	name, err = provider.ValidateTitle(name)
	if err != nil {
		return err
	}
	return c.withSession(parent, 15*time.Second, codexMetadataClientName, true, func(_ context.Context, r *rpc.Session) error {
		var result map[string]any
		return r.Call("thread/name/set", map[string]string{"threadId": id, "name": name}, &result)
	})
}
