package app

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/session"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

type ReviewRequest struct {
	ParentID    string `json:"parentId"`
	ParentName  string `json:"parentName"`
	Dir         string `json:"dir"`
	Provider    string `json:"provider"`
	Model       string `json:"model"`
	Effort      string `json:"effort"`
	Requirement string `json:"requirement"`
	Handoff     string `json:"handoff"`
}

func (a *App) LoadReviewState() (state.ReviewState, error) {
	a.reconcileReviewDeletions()
	return a.store.Reviews()
}
func (a *App) SaveReviewRule(rule state.ReviewRule) (state.ReviewRule, error) {
	if rule.ID == "" {
		rule.ID = uuid.NewString()
	}
	rule.Name = strings.TrimSpace(rule.Name)
	err := a.store.PutReviewRule(rule)
	return rule, err
}
func (a *App) DeleteReviewRule(id string) error { return a.store.DeleteReviewRule(id) }

func (a *App) noteAntigravityReviewIdentity(token, id string) {
	if strings.HasPrefix(token, "new-antigravity-review-") {
		if err := a.store.BindReviewRuntime(token, "antigravity:"+id); err != nil {
			a.log("保存审核关联失败: " + err.Error())
		}
	}
}

func (a *App) StartReviewSession(req ReviewRequest) (state.ReviewSession, error) {
	var empty state.ReviewSession
	if _, err := provider.DecodeKey(req.ParentID); err != nil || strings.HasPrefix(req.ParentID, "new-") {
		return empty, errors.New("原会话身份尚未确认，请等待原生会话保存后再审核")
	}
	if len(req.ParentName) > 512 || strings.ContainsRune(req.ParentName, 0) {
		return empty, errors.New("原会话名称过长或无效")
	}
	if strings.TrimSpace(req.Dir) == "" {
		return empty, errors.New("原会话没有可用的工作目录")
	}
	dir, err := filepath.Abs(req.Dir)
	if err != nil {
		return empty, err
	}
	info, err := os.Stat(dir)
	if err != nil {
		return empty, err
	}
	if !info.IsDir() {
		return empty, errors.New("审核工作目录不是文件夹")
	}
	id := provider.ID(req.Provider)
	if _, err = a.providers.Lookup(id); err != nil {
		return empty, err
	}
	doc, err := a.store.Reviews()
	if err != nil {
		return empty, err
	}
	for _, rec := range doc.Sessions {
		if rec.ChildID == req.ParentID || rec.RuntimeToken == req.ParentID {
			return empty, errors.New("第一版仅支持对原会话发起审核")
		}
	}
	uid := uuid.NewString()
	token := "new-" + req.Provider + "-review-" + uid
	child := ""
	if id == provider.Claude {
		token = uid
		child = uid
	}
	if len(req.Handoff) > 8<<10 || strings.ContainsRune(req.Handoff, 0) {
		return empty, errors.New("交付说明最多8 KiB，请精简后重试")
	}
	rec := state.ReviewSession{ID: uid, ParentID: req.ParentID, ParentName: req.ParentName, RuntimeToken: token, ChildID: child, Dir: dir, Provider: req.Provider, Model: strings.TrimSpace(req.Model), Effort: req.Effort, Requirement: req.Requirement, Handoff: req.Handoff, CreatedAt: time.Now().UTC().Format(time.RFC3339Nano)}
	prompt := fmt.Sprintf("请开始一次独立审核。\n原会话：%s\n原会话 ID：%s\n工作目录：%s\n这里只提供原会话标识和工作目录，未附带原会话对话全文；若要求依赖缺失的信息，请向用户说明。\n\n用户的审核要求：\n%s", req.ParentName, req.ParentID, dir, req.Requirement)
	if strings.TrimSpace(req.Handoff) != "" {
		prompt += "\n\n本次交付说明（用户已确认的摘录，不是原会话全文）：\n" + req.Handoff
	}
	reportPath, err := reviewfs.Path(rec.Dir, rec.ID, "report.md")
	if err != nil {
		return empty, err
	}
	if err = reviewfs.Ensure(rec.Dir, rec.ID, true); err != nil {
		return empty, err
	}
	rec.ReportPath = reportPath
	prompt += "\n\n请独立核对实际成果，不必读取原会话的完整历史。交付说明若含文件摘要，请先核对版本，变化时明确说明。\n完成后在对话里给出结论，并将完整审核报告保存为 UTF-8 Markdown 文件：\n" + reportPath + "\n报告应包含审核范围、发现及依据、建议、验证和未验证事项。该文件只用于本次审核报告，不代表用户已授权回传或执行修复。若写入权限不足，请明确说明，不要声称已保存。"
	if _, err = provider.ReviewArguments(id, nil, rec.Model, rec.Effort, prompt, child); err != nil {
		return empty, err
	}
	if err = a.store.PutReviewSession(rec); err != nil {
		return empty, err
	}
	if err = a.startAgentPTYWithReview(token, id, nil, dir, &reviewLaunchOptions{record: rec, prompt: prompt}); err != nil {
		if rollbackErr := a.store.DeleteReviewSession(uid); rollbackErr != nil {
			a.log("清理失败的审核记录: " + rollbackErr.Error())
		}
		return empty, err
	}
	return rec, nil
}

type reviewLaunchOptions struct {
	record state.ReviewSession
	prompt string
}

// Launch the native CLI as ConPTY's hosted console process. A GUI-subsystem
// intermediary would detach its child from the embedded console.
func (a *App) prepareReviewCommand(id provider.ID, spec *provider.LaunchSpec, review *reviewLaunchOptions) (string, error) {
	exe := spec.Executable
	var err error
	if exe == "" {
		exe, err = a.lookPath(spec.Command)
		if err != nil {
			return "", err
		}
	}
	prefix := []string{}
	ext := strings.ToLower(filepath.Ext(exe))
	if ext == ".cmd" || ext == ".bat" || ext == ".ps1" {
		entry := filepath.Join(filepath.Dir(exe), "node_modules", "@anthropic-ai", "claude-code", "cli.js")
		if id != provider.Claude {
			return "", errors.New("审核需要原生 CLI 可执行文件，无法安全执行此脚本启动器")
		}
		if _, err = os.Stat(entry); err != nil {
			return "", errors.New("未找到 Claude Node CLI 入口，请安装原生 Claude CLI")
		}
		exe, err = a.lookPath("node.exe")
		if err != nil {
			return "", err
		}
		prefix = append(prefix, entry)
	}
	args, err := provider.ReviewArguments(id, spec.Args, review.record.Model, review.record.Effort, review.prompt, review.record.ChildID)
	if err != nil {
		return "", err
	}
	launch := provider.ReviewLaunch{Executable: exe, Args: append(prefix, args...)}
	return provider.ReviewCommandLine(launch)
}

func (a *App) confirmClaudeReviewsLocked() {
	doc, err := a.store.Reviews()
	if err != nil {
		return
	}
	pending := []state.ReviewSession{}
	for _, rec := range doc.Sessions {
		if rec.Provider == "claude" && a.terms.IsRunning(rec.RuntimeToken) && !a.terms.IsSession(rec.RuntimeToken, rec.ChildID) {
			pending = append(pending, rec)
		}
	}
	if len(pending) == 0 {
		return
	}
	p, err := a.providers.Lookup(provider.Claude)
	if err != nil {
		return
	}
	source, ok := p.(provider.HistoryProvider)
	if !ok {
		return
	}
	list, err := source.ListSessions(a.runtimeContext())
	if err != nil {
		a.log("确认 Claude 审核保存失败: " + err.Error())
		return
	}
	for _, rec := range pending {
		for _, item := range list {
			key, _ := provider.EncodeKey(item.Ref)
			if key == rec.ChildID && strings.EqualFold(filepath.Clean(item.Dir), filepath.Clean(rec.Dir)) {
				if err = a.bindConfirmedClaudeReview(rec.RuntimeToken); err != nil {
					a.log("保存 Claude 审核恢复引用失败: " + err.Error())
				}
			}
		}
	}
}

// Only the exact native-history/working-directory check above may call
// this binding. A preallocated review token alone is not restore authority.
func (a *App) bindConfirmedClaudeReview(token string) error {
	if strings.Contains(token, ":") || strings.HasPrefix(token, "new-") {
		return errors.New("invalid Claude review token")
	}
	if err := session.ValidateID(token); err != nil {
		return err
	}
	return a.terms.BindIdentity(token, token, false)
}
