package app

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

const shortMaterialHashLen = 12

func shortMaterialHash(hash string) string {
	if len(hash) > shortMaterialHashLen {
		return hash[:shortMaterialHashLen]
	}
	return hash
}

// The application chooses the legacy or project location from the persisted
// record. reviewfs only operates on the checked filesystem location.
func (a *App) reviewReportPath(rec state.ReviewSession) (string, error) {
	if rec.ReportPath == "" {
		return a.store.ReviewMaterialPath(rec.ID, "report")
	}
	expected, err := reviewfs.Path(rec.Dir, rec.ID, "report.md")
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(filepath.Clean(rec.ReportPath), expected) {
		return "", errors.New("审核报告路径与工作目录不一致")
	}
	return expected, nil
}

func (a *App) confirmedReviewReportFile(rec state.ReviewSession, report state.ReviewReport) (InstructionFile, error) {
	path, err := a.reviewReportPath(rec)
	if err != nil {
		return InstructionFile{}, err
	}
	var file *os.File
	var dir *reviewfs.Dir
	if rec.ReportPath != "" {
		dir, err = reviewfs.Open(rec.Dir, rec.ID, false)
		if err != nil {
			return InstructionFile{}, fmt.Errorf("审核报告不可读取，请先读取最新报告：%w", err)
		}
		defer dir.Close()
		file, err = dir.OpenFile("report.md", false)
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
	confirmed, err := reviewfs.ConfirmReport(file, dir, report.Body)
	if err != nil {
		return InstructionFile{}, err
	}
	return InstructionFile{Path: path, Hash: confirmed.Hash, Size: confirmed.Size}, nil
}
