package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

type NativeDeleteCapability struct {
	Supported    bool   `json:"supported"`
	Instructions string `json:"instructions"`
}
type NativeDeletionProvider interface {
	NativeDeleteCapability(context.Context) (NativeDeleteCapability, error)
	DeleteNativeSession(context.Context, string, string) error
	FindNativeSessionForDelete(context.Context, string) (Session, bool, error)
}

func (p *ClaudeAdapter) NativeDeleteCapability(context.Context) (NativeDeleteCapability, error) {
	return NativeDeleteCapability{Supported: p.DeleteNative != nil}, nil
}
func (p *ClaudeAdapter) DeleteNativeSession(ctx context.Context, id, dir string) error {
	if !uuidPattern.MatchString(id) || p.DeleteNative == nil {
		return errors.New("Claude 原生删除不可用或会话 ID 无效")
	}
	return p.DeleteNative(ctx, id, dir)
}
func (p *ClaudeAdapter) FindNativeSessionForDelete(ctx context.Context, id string) (Session, bool, error) {
	if p.FreshHistory == nil {
		return Session{}, false, errors.New("Claude 完整原生历史核验不可用")
	}
	list, err := p.FreshHistory()
	if err != nil {
		return Session{}, false, err
	}
	for _, v := range list {
		if v != nil && v.ID == id {
			return Session{Ref: SessionRef{Claude, id}, Dir: v.Dir, Name: v.Name}, true, nil
		}
	}
	return Session{}, false, nil
}
func DeleteClaude(parent context.Context, lookup func(string) (string, error), id, dir string) error {
	if !uuidPattern.MatchString(id) || strings.TrimSpace(dir) == "" {
		return errors.New("Claude 删除目标无效")
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	node, err := lookup("node")
	if err != nil {
		return fmt.Errorf("Claude 原生删除需要 Node.js: %w", err)
	}
	payload, _ := json.Marshal(map[string]string{"operation": "delete", "sessionId": id, "dir": dir})
	cmd := exec.CommandContext(ctx, node, "-", string(payload))
	configureRPCProcess(cmd)
	cmd.Stdin = bytes.NewReader(claudeRenameHelper)
	var stdout, stderr reviewModelOutput
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err = cmd.Run(); err != nil {
		return fmt.Errorf("Claude SDK 删除未确认: %w", err)
	}
	var result struct {
		SessionID string `json:"sessionId"`
		Deleted   bool   `json:"deleted"`
	}
	if json.Unmarshal(stdout.Bytes(), &result) != nil || !result.Deleted || result.SessionID != id {
		return errors.New("Claude SDK 未确认目标会话的删除")
	}
	return nil
}
func (p *CodexAdapter) deletionSource() (NativeDeletionProvider, error) {
	source, ok := p.History.(NativeDeletionProvider)
	if !ok {
		return nil, errors.New("Codex 原生删除不可用")
	}
	return source, nil
}
func (p *CodexAdapter) NativeDeleteCapability(ctx context.Context) (NativeDeleteCapability, error) {
	source, err := p.deletionSource()
	if err != nil {
		return NativeDeleteCapability{}, err
	}
	return source.NativeDeleteCapability(ctx)
}
func (p *CodexAdapter) DeleteNativeSession(ctx context.Context, id, dir string) error {
	source, err := p.deletionSource()
	if err != nil {
		return err
	}
	err = source.DeleteNativeSession(ctx, id, dir)
	p.invalidateHistory()
	return err
}
func (p *CodexAdapter) FindNativeSessionForDelete(ctx context.Context, id string) (Session, bool, error) {
	source, err := p.deletionSource()
	if err != nil {
		return Session{}, false, err
	}
	return source.FindNativeSessionForDelete(ctx, id)
}
func (*CodexRPC) NativeDeleteCapability(context.Context) (NativeDeleteCapability, error) {
	return NativeDeleteCapability{Supported: true}, nil
}
func (c *CodexRPC) DeleteNativeSession(parent context.Context, id, dir string) error {
	if !uuidPattern.MatchString(id) {
		return errors.New("Codex 删除需要完整会话 UUID")
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	conn, err := c.Open(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	r := newMetadataRPCSession(ctx, conn)
	var result map[string]any
	if err = r.call("initialize", map[string]any{"clientInfo": map[string]string{"name": "TheOne", "version": "1"}}, &result); err != nil {
		return err
	}
	if _, err = conn.Write([]byte("{\"method\":\"initialized\"}\n")); err != nil {
		return err
	}
	return r.call("thread/delete", map[string]string{"threadId": id}, &result)
}
func (c *CodexRPC) FindNativeSessionForDelete(ctx context.Context, id string) (Session, bool, error) {
	for _, archived := range []bool{false, true} {
		list, err := c.listSessionHistory(ctx, archived, true)
		if err != nil {
			return Session{}, false, err
		}
		for _, v := range list {
			if v.Ref.ID == id {
				return v, true, nil
			}
		}
	}
	return Session{}, false, nil
}

const agNativeDeleteInstructions = "当前 Antigravity CLI 不支持命令删除。先关闭该审核终端，再在另一个 Antigravity 终端输入 /resume，选中对应会话后按 F4，并在原生确认中删除；完成后点击「核验删除结果」。"

var agDeleteUsage = regexp.MustCompile(`(?mi)^Usage:\s*\S+\s+conversations\s+clean\b`)

func supportsAGNativeDelete(help string) bool {
	return agDeleteUsage.MatchString(help) && strings.Contains(help, "--yes") && strings.Contains(strings.ToLower(help), "[id")
}
func (p *AntigravityAdapter) NativeDeleteCapability(parent context.Context) (NativeDeleteCapability, error) {
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	bin, err := p.resolveExecutable()
	if err != nil {
		return NativeDeleteCapability{Instructions: agNativeDeleteInstructions}, nil
	}
	cmd := exec.CommandContext(ctx, bin, "conversations", "clean", "--help")
	configureRPCProcess(cmd)
	cmd.Env = append(os.Environ(), antigravityDisableAutoUpdateEnv)
	cmd.Dir = os.TempDir()
	return probeAGNativeDelete(ctx, cmd)
}

func probeAGNativeDelete(ctx context.Context, cmd *exec.Cmd) (NativeDeleteCapability, error) {
	var out reviewModelOutput
	// Expose only Write so io.Copy cannot use the embedded bytes.Buffer's
	// ReadFrom method to bypass the output limit.
	sink := struct{ io.Writer }{&out}
	cmd.Stdout = sink
	// agy 1.5.22 writes successful --help output to stderr. Use the same
	// bounded writer for both streams; os/exec serializes writes to it.
	cmd.Stderr = sink
	err := cmd.Run()
	if ctx.Err() != nil {
		return NativeDeleteCapability{}, ctx.Err()
	}
	if err != nil || !supportsAGNativeDelete(out.String()) {
		return NativeDeleteCapability{Instructions: agNativeDeleteInstructions}, nil
	}
	return NativeDeleteCapability{Supported: true}, nil
}
func (p *AntigravityAdapter) DeleteNativeSession(parent context.Context, id, dir string) error {
	if !uuidPattern.MatchString(id) {
		return errors.New("Antigravity 删除需要完整会话 UUID")
	}
	cap, err := p.NativeDeleteCapability(parent)
	if err != nil {
		return err
	}
	if !cap.Supported {
		return errors.New(cap.Instructions)
	}
	ctx, cancel := context.WithTimeout(parent, 20*time.Second)
	defer cancel()
	bin, err := p.resolveExecutable()
	if err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, bin, "conversations", "clean", "--yes", id)
	configureRPCProcess(cmd)
	cmd.Env = append(os.Environ(), antigravityDisableAutoUpdateEnv)
	cmd.Dir = os.TempDir()
	cmd.Stderr = io.Discard
	var out reviewModelOutput
	cmd.Stdout = &out
	if err = cmd.Run(); err != nil {
		return fmt.Errorf("Antigravity 原生删除未确认: %w", err)
	}
	// clean may skip active sessions with exit 0. The app independently verifies.
	return nil
}
func (p *AntigravityAdapter) FindNativeSessionForDelete(ctx context.Context, id string) (Session, bool, error) {
	list, err := p.readHistory(ctx, true, "")
	if err != nil {
		return Session{}, false, err
	}
	for _, v := range list {
		if v.Ref.ID == id {
			return v, true, nil
		}
	}
	return Session{}, false, nil
}
