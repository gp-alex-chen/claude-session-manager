package app

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type InstructionFile struct {
	Path string `json:"path"`
	Hash string `json:"hash"`
	Size int64  `json:"size"`
}
type FileInstructionRequest struct {
	Target       string `json:"target"`
	ReviewID     string `json:"reviewId,omitempty"`
	Path         string `json:"path"`
	Instruction  string `json:"instruction"`
	ExpectedHash string `json:"expectedHash,omitempty"`
}
type fileTaskTarget struct {
	token  string
	ticket *terminal.FileInputTicket
	ag     *provider.FileTerminalTarget
}
type fileTerminalProvider interface {
	PrepareFileTerminal(string, string) (*provider.FileTerminalTarget, error)
	GuardFileTerminal(*provider.FileTerminalTarget, int) (func() error, func(), error)
	FileInstructionReceipt(string, string) string
}

func validFileInstruction(text string) bool {
	if strings.TrimSpace(text) == "" || len(text) > 1024 || !utf8.ValidString(text) {
		return false
	}
	for _, r := range text {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func readInstructionFile(path string) (InstructionFile, error) {
	if !filepath.IsAbs(path) || !utf8.ValidString(path) {
		return InstructionFile{}, errors.New("请选择绝对路径的本地文本文件")
	}
	for _, r := range path {
		if unicode.IsControl(r) {
			return InstructionFile{}, errors.New("文件路径含控制字符")
		}
	}
	ext := strings.ToLower(filepath.Ext(path))
	if ext != ".md" && ext != ".markdown" && ext != ".txt" {
		return InstructionFile{}, errors.New("请选择 Markdown 或 TXT 文件")
	}
	file, err := os.Open(path)
	if err != nil {
		return InstructionFile{}, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > 2<<20 {
		return InstructionFile{}, errors.New("任务文件必须是普通文本文件，且最多 2 MiB")
	}
	body, err := io.ReadAll(io.LimitReader(file, (2<<20)+1))
	if err != nil {
		return InstructionFile{}, err
	}
	if len(body) > 2<<20 || !utf8.Valid(body) || bytesContainNUL(body) {
		return InstructionFile{}, errors.New("任务文件必须为 UTF-8 文本，且最多 2 MiB")
	}
	hash := sha256.Sum256(body)
	return InstructionFile{Path: filepath.Clean(path), Hash: hex.EncodeToString(hash[:]), Size: int64(len(body))}, nil
}
func bytesContainNUL(data []byte) bool {
	for _, b := range data {
		if b == 0 {
			return true
		}
	}
	return false
}

func (a *App) ChooseInstructionFile() (InstructionFile, error) {
	choose := a.chooseFileFn
	if choose == nil {
		choose = runtime.OpenFileDialog
	}
	path, err := choose(a.runtimeContext(), runtime.OpenDialogOptions{Title: "选择本地任务文件", Filters: []runtime.FileFilter{{DisplayName: "文本任务 (*.md; *.txt)", Pattern: "*.md;*.markdown;*.txt"}}})
	if err != nil || path == "" {
		return InstructionFile{}, err
	}
	return readInstructionFile(path)
}

func (a *App) liveFileTarget(key string) (string, string, error) {
	ref, err := provider.DecodeKey(key)
	if err != nil || (ref.Provider != provider.Codex && ref.Provider != provider.Antigravity) {
		return "", "", errors.New("仅支持已有的 Codex 或 Antigravity 会话")
	}
	if err = a.reviewDeletionError(key); err != nil {
		return "", "", err
	}
	p, err := a.providers.Lookup(ref.Provider)
	if err != nil {
		return "", "", err
	}
	source, ok := p.(provider.StatusSource)
	if !ok {
		return "", "", errors.New("目标会话状态不可用")
	}
	rows, err := source.Status(a.runtimeContext())
	if err != nil {
		return "", "", err
	}
	token, dir := "", ""
	for _, row := range rows {
		if row.SessionID == ref.ID && a.terms.IsRunning(row.RuntimeToken) {
			if token != "" {
				return "", "", errors.New("目标会话有多个终端，请保留一个后再发送")
			}
			token, dir = row.RuntimeToken, row.Cwd
		}
	}
	if token == "" || !filepath.IsAbs(dir) {
		return "", "", errors.New("请先在 TheOne 中打开目标会话并等待身份确认")
	}
	return token, dir, nil
}

func (a *App) PrepareFileInstruction(req FileInstructionRequest) (state.FileTask, error) {
	if !validFileInstruction(req.Instruction) {
		return state.FileTask{}, errors.New("操作要求必须为单行文本，且最多 1 KiB")
	}
	file, err := readInstructionFile(req.Path)
	if err != nil {
		return state.FileTask{}, err
	}
	if req.ExpectedHash != "" && req.ExpectedHash != file.Hash {
		return state.FileTask{}, errors.New("文件自选择或确认后已变化，请重新选择确认版本")
	}
	if req.ReviewID != "" && req.ExpectedHash == "" {
		return state.FileTask{}, errors.New("复审材料缺少确认版本，请重新准备")
	}
	token, dir, err := a.liveFileTarget(req.Target)
	if err != nil {
		return state.FileTask{}, err
	}
	if req.ReviewID != "" {
		if err = a.checkReviewContinuationFile(req.ReviewID, req.Target, dir, file); err != nil {
			return state.FileTask{}, err
		}
	}
	target := &fileTaskTarget{token: token}
	target.ticket, err = a.terms.PrepareFileInput(token)
	if err != nil {
		return state.FileTask{}, err
	}
	ref, _ := provider.DecodeKey(req.Target)
	if ref.Provider == provider.Antigravity {
		p, _ := a.providers.Lookup(ref.Provider)
		native, ok := p.(fileTerminalProvider)
		if !ok {
			return state.FileTask{}, errors.New("当前 AG 版本尚不能接收文件指令")
		}
		target.ag, err = native.PrepareFileTerminal(token, ref.ID)
		if err != nil {
			return state.FileTask{}, err
		}
	}
	id := uuid.NewString()
	item := state.FileTask{ID: id, ReviewID: req.ReviewID, Target: req.Target, Dir: dir, Path: file.Path, Hash: file.Hash, Size: file.Size, Instruction: strings.TrimSpace(req.Instruction), Stage: "prepared", Message: "等待本次发送确认", CreatedAt: time.Now().UTC().Format(time.RFC3339Nano)}
	item.Text = fmt.Sprintf("[TheOne 文件任务 %s] 请读取「%s」，%s 文件 SHA256：%s；若内容已变化，请先说明。", id, file.Path, item.Instruction, file.Hash)
	if err = a.store.PutFileTask(item); err != nil {
		return state.FileTask{}, err
	}
	a.fileTasksMu.Lock()
	if a.fileTaskTargets == nil {
		a.fileTaskTargets = map[string]*fileTaskTarget{}
	}
	a.fileTaskTargets[id] = target
	a.fileTasksMu.Unlock()
	return item, nil
}

func (a *App) fileTask(id string) (state.FileTask, error) {
	items, err := a.store.FileTasks()
	if err != nil {
		return state.FileTask{}, err
	}
	for _, item := range items {
		if item.ID == id {
			return item, nil
		}
	}
	return state.FileTask{}, errors.New("文件任务不存在")
}

func (a *App) SendFileInstruction(id string, inputReady bool) (state.FileTask, error) {
	var result state.FileTask
	err := a.store.WithFileTaskDispatch(func() error {
		item, err := a.fileTask(id)
		if err != nil {
			return err
		}
		result = item
		if item.Stage != "prepared" {
			return nil
		}
		a.fileTasksMu.Lock()
		target := a.fileTaskTargets[id]
		a.fileTasksMu.Unlock()
		reject := func(cause error) error {
			_, err := a.store.TransitionFileTask(id, "prepared", "canceled", cause.Error(), "", "")
			result, _ = a.fileTask(id)
			return err
		}
		if target == nil {
			return reject(errors.New("发送确认已过期，请重新选择文件并发送"))
		}
		defer func() { a.fileTasksMu.Lock(); delete(a.fileTaskTargets, id); a.fileTasksMu.Unlock() }()
		a.lifecycleMu.Lock()
		stopping := a.stopping
		a.lifecycleMu.Unlock()
		if stopping {
			return reject(errors.New("应用正在退出，未发送"))
		}
		token, dir, err := a.liveFileTarget(item.Target)
		if err != nil {
			return reject(err)
		}
		if token != target.token || !strings.EqualFold(filepath.Clean(dir), filepath.Clean(item.Dir)) {
			return reject(errors.New("目标会话已变化，请重新确认"))
		}
		file, err := readInstructionFile(item.Path)
		if err != nil {
			return reject(err)
		}
		if file.Hash != item.Hash || file.Size != item.Size {
			return reject(errors.New("任务文件已变化，请重新选择确认版本"))
		}
		if item.ReviewID != "" {
			if err = a.checkReviewContinuationFile(item.ReviewID, item.Target, dir, file); err != nil {
				return reject(err)
			}
		}
		ref, _ := provider.DecodeKey(item.Target)
		p, _ := a.providers.Lookup(ref.Provider)
		attempted := false
		before := func() error {
			if ref.Provider == provider.Codex && !a.terms.FileInputUnchanged(token, target.ticket) {
				return errors.New("目标终端或输入已变化，请重新确认")
			}
			a.lifecycleMu.Lock()
			stopping := a.stopping
			a.lifecycleMu.Unlock()
			if stopping {
				return errors.New("应用正在退出，未发送")
			}
			if item.ReviewID != "" {
				current, err := readInstructionFile(item.Path)
				if err != nil {
					return err
				}
				if current.Hash != item.Hash || current.Size != item.Size {
					return errors.New("复审材料已变化，请重新准备")
				}
				if err := a.checkReviewContinuationFile(item.ReviewID, item.Target, dir, current); err != nil {
					return err
				}
			} else if err := a.reviewDeletionError(item.Target); err != nil {
				return err
			}
			changed, err := a.store.TransitionFileTask(id, "prepared", "dispatching", "正在发送，尚未确认接收", "", "")
			if err != nil {
				return err
			}
			if !changed {
				return errors.New("任务状态已变化，未重复发送")
			}
			attempted = true
			return nil
		}
		stage, note, turn, receipt := "accepted", "目标会话已接收；执行结果请查看原会话", "", ""
		if ref.Provider == provider.Codex {
			if !a.terms.FileInputUnchanged(token, target.ticket) {
				return reject(errors.New("目标终端或输入已变化，请重新确认"))
			}
			sender, ok := p.(provider.ReviewMessageSender)
			if !ok {
				return reject(errors.New("Codex 原生发送能力不可用"))
			}
			response, sendErr := sender.SendReviewMessage(a.runtimeContext(), ref.ID, item.Dir, item.Text, before)
			err = sendErr
			turn, receipt = response.TurnID, "native-turn"
			if !attempted {
				return reject(coalesceFileError(err))
			}
			if err != nil || turn == "" {
				stage, note = "unknown", "接收结果未知，未自动重发；请查看目标会话"
			}
		} else {
			if !inputReady {
				return reject(errors.New("请先确认 AG 输入框为空且没有菜单"))
			}
			native := p.(fileTerminalProvider)
			guard, closeGuard, guardErr := native.GuardFileTerminal(target.ag, target.ticket.RootPID)
			if guardErr != nil {
				return reject(guardErr)
			}
			defer closeGuard()
			_, err = a.terms.SubmitFileInput(token, target.ticket, item.Text, guard, before)
			if !attempted {
				return reject(coalesceFileError(err))
			}
			stage, note, receipt = "submitted", "输入已写入 AG，接收待核验；请查看原会话", "pty-write"
			if err != nil {
				stage, note = "unknown", "输入写入结果未知，已停止后续提交；请查看目标会话"
			}
		}
		if _, saveErr := a.store.TransitionFileTask(id, "dispatching", stage, note, turn, receipt); saveErr != nil {
			return saveErr
		}
		result, err = a.fileTask(id)
		return err
	})
	return result, err
}
func coalesceFileError(err error) error {
	if err != nil {
		return err
	}
	return errors.New("目标会话尚未准备接收")
}

func (a *App) ListFileInstructions(key string) ([]state.FileTask, error) {
	ref, err := provider.DecodeKey(key)
	if err != nil {
		return nil, err
	}
	if err = a.store.RecoverFileTasks(); err != nil {
		return nil, err
	}
	items, err := a.store.FileTasks()
	if err != nil {
		return nil, err
	}
	out := []state.FileTask{}
	for _, item := range items {
		if item.Target != key {
			continue
		}
		if item.Stage == "submitted" && ref.Provider == provider.Antigravity {
			p, _ := a.providers.Lookup(ref.Provider)
			if native, ok := p.(fileTerminalProvider); ok {
				if receipt := native.FileInstructionReceipt(ref.ID, item.Text); receipt != "" {
					_, err = a.store.TransitionFileTask(item.ID, "submitted", "accepted", "目标 AG 会话已记录该指令；处理结果请查看原会话", receipt, "native-transcript")
					if err != nil {
						return nil, err
					}
					item, err = a.fileTask(item.ID)
					if err != nil {
						return nil, err
					}
				}
			}
		}
		out = append(out, item)
	}
	return out, nil
}
