package app

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

var reviewPathComponent = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

func projectReviewFile(rec state.ReviewSession, name string) (string, error) {
	if !filepath.IsAbs(rec.Dir) || !reviewPathComponent.MatchString(rec.ID) || name != filepath.Base(name) || strings.ContainsAny(name, "<>:\"/\\|?*\x00") {
		return "", errors.New("审核工作目录或材料名称无效")
	}
	return filepath.Join(rec.Dir, ".theone", "reviews", rec.ID, name), nil
}

func (a *App) reviewReportPath(rec state.ReviewSession) (string, error) {
	if rec.ReportPath == "" {
		return a.store.ReviewMaterialPath(rec.ID, "report")
	}
	expected, err := projectReviewFile(rec, "report.md")
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(filepath.Clean(rec.ReportPath), expected) {
		return "", errors.New("审核报告路径与工作目录不一致")
	}
	return expected, nil
}

// Only application-owned descendants are checked. An explicitly selected
// workspace may itself be a legitimate Windows directory mapping.
func ensureProjectReviewDir(rec state.ReviewSession, create bool) error {
	unlock, err := lockProjectReviewDir(rec, create)
	if err != nil {
		return err
	}
	unlock()
	return nil
}

func lockProjectReviewDir(rec state.ReviewSession, create bool) (func(), error) {
	dir, err := openProjectReviewDir(rec, create)
	if err != nil {
		return nil, err
	}
	return dir.close, nil
}

func writeProjectReviewFile(rec state.ReviewSession, name, body string) (string, error) {
	path, err := projectReviewFile(rec, name)
	if err != nil {
		return "", err
	}
	dir, err := openProjectReviewDir(rec, true)
	if err != nil {
		return "", err
	}
	defer dir.close()
	file, err := dir.open(name, true)
	if os.IsExist(err) {
		existing, readErr := dir.open(name, false)
		if readErr != nil {
			return "", readErr
		}
		defer existing.Close()
		info, statErr := existing.Stat()
		if statErr != nil || info.Size() != int64(len(body)) {
			return "", errors.New("已有审核材料内容不同，未覆盖文件")
		}
		data, readErr := io.ReadAll(io.LimitReader(existing, int64(len(body))+1))
		if readErr == nil && string(data) == body {
			return path, dir.checkLocation()
		}
		return "", errors.New("已有审核材料内容不同，未覆盖文件")
	}
	if err != nil {
		return "", err
	}
	_, writeErr := file.WriteString(body)
	if writeErr == nil {
		writeErr = file.Sync()
	}
	closeErr := file.Close()
	if writeErr != nil {
		return "", fmt.Errorf("审核材料写入失败：%w", writeErr)
	}
	if closeErr != nil {
		return "", closeErr
	}
	return path, dir.checkLocation()
}

func (a *App) confirmedReviewReportFile(rec state.ReviewSession, report state.ReviewReport) (InstructionFile, error) {
	path, err := a.reviewReportPath(rec)
	if err != nil {
		return InstructionFile{}, err
	}
	var file *os.File
	var dir *reviewDirectory
	if rec.ReportPath != "" {
		dir, err = openProjectReviewDir(rec, false)
		if err != nil {
			return InstructionFile{}, fmt.Errorf("审核报告不可读取，请先读取最新报告：%w", err)
		}
		defer dir.close()
		file, err = dir.open("report.md", false)
	} else {
		var info os.FileInfo
		info, err = os.Lstat(path)
		if err == nil && !info.Mode().IsRegular() {
			return InstructionFile{}, errors.New("审核报告必须是普通文件")
		}
		if err == nil {
			file, err = os.Open(path)
		}
	}
	if err != nil {
		return InstructionFile{}, fmt.Errorf("审核报告不可读取，请先让审核会话保存报告文件：%w", err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > 64<<10 {
		return InstructionFile{}, errors.New("审核报告必须是普通 UTF-8 文件，且最多64 KiB")
	}
	data, err := io.ReadAll(io.LimitReader(file, (64<<10)+1))
	if err != nil || len(data) > 64<<10 || !utf8.Valid(data) || bytesContainNUL(data) {
		return InstructionFile{}, errors.New("审核报告读取失败、过长或不是 UTF-8 文本")
	}
	if dir != nil {
		if err = dir.checkLocation(); err != nil {
			return InstructionFile{}, err
		}
	}
	if strings.TrimPrefix(string(data), "\ufeff") != report.Body {
		return InstructionFile{}, errors.New("审核报告文件已变化，请点击“读取最新报告”后再回传")
	}
	return InstructionFile{Path: path, Hash: state.ReviewTextHash(string(data)), Size: int64(len(data))}, nil
}
