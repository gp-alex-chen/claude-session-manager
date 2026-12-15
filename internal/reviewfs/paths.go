// Package reviewfs owns the application-controlled review material paths and
// the checked directory/file operations. It has no App or persisted DTOs.
package reviewfs

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

var reviewID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

func validFileName(name string) bool {
	return name != "" && name != "." && name != ".." &&
		name == filepath.Base(name) && !strings.ContainsAny(name, "<>:\"/\\|?*\x00")
}

func Path(root, id, name string) (string, error) {
	if !filepath.IsAbs(root) || !reviewID.MatchString(id) || !validFileName(name) {
		return "", errors.New("审核工作目录或材料名称无效")
	}
	return filepath.Join(root, ".theone", "reviews", id, name), nil
}

// RefPath returns the validated path for a session reference snapshot under
// <root>/.theone/refs/<name>.
func RefPath(root, name string) (string, error) {
	if !filepath.IsAbs(root) || !validFileName(name) {
		return "", errors.New("引用工作目录或文件名称无效")
	}
	return filepath.Join(root, ".theone", "refs", name), nil
}

const refsGitIgnoreBody = "*\n"

// WriteRef writes (or refreshes) a session reference snapshot under
// <root>/.theone/refs/<name> using checked relative handles and ensures
// <root>/.theone/refs/.gitignore exists so target Git repositories stay clean.
func WriteRef(root, name, body string) (string, error) {
	if strings.EqualFold(name, ".gitignore") {
		return "", errors.New("引用文件名称无效")
	}
	path, err := RefPath(root, name)
	if err != nil {
		return "", err
	}
	dir, err := OpenRefs(root, true)
	if err != nil {
		return "", err
	}
	defer dir.Close()
	if err := ensureRefsGitIgnore(dir); err != nil {
		return "", err
	}
	file, err := dir.OpenFileWritable(name)
	if err != nil {
		return "", err
	}
	writeErr := file.Truncate(0)
	if writeErr == nil {
		_, writeErr = file.Seek(0, io.SeekStart)
	}
	if writeErr == nil {
		_, writeErr = file.WriteString(body)
	}
	if writeErr == nil {
		writeErr = file.Sync()
	}
	closeErr := file.Close()
	if writeErr != nil {
		return "", fmt.Errorf("引用快照写入失败：%w", writeErr)
	}
	if closeErr != nil {
		return "", closeErr
	}
	return path, dir.CheckLocation()
}

func ensureRefsGitIgnore(dir *Dir) error {
	file, err := dir.OpenFile(".gitignore", true)
	if os.IsExist(err) {
		existing, readErr := dir.OpenFile(".gitignore", false)
		if readErr != nil {
			return readErr
		}
		return existing.Close()
	}
	if err != nil {
		return err
	}
	_, writeErr := file.WriteString(refsGitIgnoreBody)
	if writeErr == nil {
		writeErr = file.Sync()
	}
	closeErr := file.Close()
	if writeErr != nil {
		return fmt.Errorf("引用目录 .gitignore 写入失败：%w", writeErr)
	}
	return closeErr
}

// Ensure checks only application-owned descendants. A user-selected workspace
// may itself be a legitimate Windows directory mapping.
func Ensure(root, id string, create bool) error {
	dir, err := Open(root, id, create)
	if err != nil {
		return err
	}
	dir.Close()
	return nil
}

// Write creates a material exclusively. A previous identical material may be
// reused, but a differing file is never overwritten.
func Write(root, id, name, body string) (string, error) {
	path, err := Path(root, id, name)
	if err != nil {
		return "", err
	}
	dir, err := Open(root, id, true)
	if err != nil {
		return "", err
	}
	defer dir.Close()
	file, err := dir.OpenFile(name, true)
	if os.IsExist(err) {
		existing, readErr := dir.OpenFile(name, false)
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
			return path, dir.CheckLocation()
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
	return path, dir.CheckLocation()
}

const maxReportBytes = 64 << 10

// ReadReportText consumes the checked report file. If it came from an owned
// directory, revalidate that directory after the read before using the text.
func ReadReportText(file *os.File, dir *Dir) (string, error) {
	data, readErr := io.ReadAll(io.LimitReader(file, maxReportBytes+1))
	_ = file.Close()
	if dir != nil {
		if err := dir.CheckLocation(); err != nil {
			return "", err
		}
	}
	if readErr != nil || len(data) > maxReportBytes || !utf8.Valid(data) {
		return "", errors.New("审核报告读取失败、过长或不是 UTF-8 文本")
	}
	return strings.TrimPrefix(string(data), "\ufeff"), nil
}

type ConfirmedFile struct {
	Hash string
	Size int64
}

// ConfirmReport compares the BOM-stripped body with the approved report
// snapshot while hashing the exact bytes the target will receive. The caller
// retains the file/dir handles and closes them after return.
func ConfirmReport(file *os.File, dir *Dir, expectedBody string) (ConfirmedFile, error) {
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxReportBytes {
		return ConfirmedFile{}, errors.New("审核报告必须是普通 UTF-8 文件，且最多64 KiB")
	}
	data, err := io.ReadAll(io.LimitReader(file, maxReportBytes+1))
	if err != nil || len(data) > maxReportBytes || !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return ConfirmedFile{}, errors.New("审核报告读取失败、过长或不是 UTF-8 文本")
	}
	if dir != nil {
		if err = dir.CheckLocation(); err != nil {
			return ConfirmedFile{}, err
		}
	}
	if strings.TrimPrefix(string(data), "\ufeff") != expectedBody {
		return ConfirmedFile{}, errors.New("审核报告文件已变化，请点击“读取最新报告”后再回传")
	}
	digest := sha256.Sum256(data)
	return ConfirmedFile{Hash: hex.EncodeToString(digest[:]), Size: int64(len(data))}, nil
}
