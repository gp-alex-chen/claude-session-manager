package app

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"unicode"

	"golang.org/x/sys/windows"
)

var (
	terminalPathLocation     = regexp.MustCompile(`(?i):L?([0-9]+)(?::([0-9]+))?(?:[-–—]L?[0-9]+(?::[0-9]+)?)?$`)
	terminalFragmentLocation = regexp.MustCompile(`(?i)^L?([0-9]+)(?:[:C]([0-9]+))?(?:[-–—]L?[0-9]+(?:[:C][0-9]+)?)?$`)
)

type terminalPath struct {
	path         string
	line, column int
}

// OpenTerminalPath opens a path chosen from terminal output. Relative paths use
// the session directory supplied by the terminal controller.
func (a *App) OpenTerminalPath(dir, target, action string) error {
	return openTerminalPath(dir, target, action, openTerminalFile, openFolderFn)
}

func openTerminalPath(dir, rawTarget, action string, openFile func(terminalPath) error, openFolder func(string) error) error {
	if action != "open" && action != "folder" {
		return errors.New("未知的路径操作")
	}
	target, err := resolveTerminalPath(dir, rawTarget)
	if err != nil {
		return err
	}
	info, err := os.Stat(target.path)
	if err != nil {
		return fmt.Errorf("路径不可用 %q: %w", target.path, err)
	}
	if info.IsDir() {
		return openFolder(target.path)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("无法打开此文件类型: %q", target.path)
	}
	if action == "folder" {
		return openFolder(filepath.Dir(target.path))
	}
	return openFile(target)
}

func resolveTerminalPath(dir, target string) (terminalPath, error) {
	var result terminalPath
	var fragment string
	if scheme, _, ok := strings.Cut(target, ":"); ok && strings.EqualFold(scheme, "file") {
		uri, err := url.Parse(target)
		if err != nil || uri.Opaque != "" || uri.User != nil || (uri.Host != "" && !strings.EqualFold(uri.Host, "localhost")) {
			return result, errors.New("无效的本地文件链接")
		}
		target = strings.TrimPrefix(uri.Path, "/")
		if !hasLocalDrive(target) {
			return result, errors.New("文件链接需要本地盘符")
		}
		fragment = uri.Fragment
	}
	volume := filepath.VolumeName(target)
	position := terminalPathLocation.FindStringSubmatch(target[len(volume):])
	if position != nil {
		target = strings.TrimSuffix(target, position[0])
	} else {
		position = terminalFragmentLocation.FindStringSubmatch(fragment)
	}
	text := target[len(volume):]
	if target == "" || strings.ContainsAny(text, `<>:"|?*`) || strings.IndexFunc(text, unicode.IsControl) >= 0 {
		return result, errors.New("无效的本地路径")
	}
	if !hasLocalDrive(target) {
		if strings.HasPrefix(target, `\`) || strings.HasPrefix(target, "/") || volume != "" {
			return result, errors.New("无效的本地路径")
		}
		if !hasLocalDrive(dir) {
			return result, errors.New("会话目录不可用，无法解析相对路径")
		}
		target = filepath.Join(dir, target)
	}
	path := filepath.Clean(target)
	name := strings.TrimLeft(path[2:], `\/`)
	if name != "" && !filepath.IsLocal(name) {
		return result, errors.New("无效的本地路径")
	}
	if position != nil {
		line, err := strconv.ParseInt(position[1], 10, 32)
		if err != nil || line < 1 {
			return result, errors.New("无效的文件行号")
		}
		result.line = int(line)
		if position[2] != "" {
			column, err := strconv.ParseInt(position[2], 10, 32)
			if err != nil || column < 1 {
				return result, errors.New("无效的文件列号")
			}
			result.column = int(column)
		}
	}
	result.path = path
	return result, nil
}

func hasLocalDrive(path string) bool {
	volume := filepath.VolumeName(path)
	return len(volume) == 2 && volume[1] == ':' &&
		strings.IndexByte("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz", volume[0]) >= 0 && filepath.IsAbs(path)
}

func (target terminalPath) gotoArgument() string {
	return fmt.Sprintf("%s:%d:%d", target.path, target.line, max(1, target.column))
}

func findVSCode() string {
	var candidates []string
	if exe, err := exec.LookPath("Code.exe"); err == nil {
		candidates = append(candidates, exe)
	}
	if launcher, err := exec.LookPath("code.cmd"); err == nil && filepath.IsAbs(launcher) {
		candidates = append(candidates, filepath.Join(filepath.Dir(launcher), "..", "Code.exe"))
	}
	for _, root := range []string{
		filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs"),
		os.Getenv("ProgramFiles"),
		os.Getenv("ProgramFiles(x86)"),
	} {
		if filepath.IsAbs(root) {
			candidates = append(candidates, filepath.Join(root, "Microsoft VS Code", "Code.exe"))
		}
	}
	for _, exe := range candidates {
		if !filepath.IsAbs(exe) {
			continue
		}
		if info, err := os.Stat(exe); err == nil && info.Mode().IsRegular() {
			return exe
		}
	}
	return ""
}

func openTerminalFile(target terminalPath) error {
	if target.line == 0 {
		return shellOpenTerminalTarget(target.path, filepath.Dir(target.path))
	}
	argument := target.gotoArgument()
	if exe := findVSCode(); exe != "" {
		cmd := exec.Command(exe, "--goto", argument)
		if err := cmd.Start(); err != nil {
			return fmt.Errorf("VS Code 跳转失败: %w", err)
		}
		return cmd.Process.Release()
	}
	uri := url.URL{Scheme: "vscode", Host: "file", Path: "/" + filepath.ToSlash(argument)}
	if err := shellOpenTerminalTarget(uri.String(), ""); err != nil {
		return fmt.Errorf("VS Code 跳转失败: %w", err)
	}
	return nil
}

func shellOpenTerminalTarget(target, workDir string) error {
	verb, _ := windows.UTF16PtrFromString("open")
	file, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	var dir *uint16
	if workDir != "" {
		dir, err = windows.UTF16PtrFromString(workDir)
		if err != nil {
			return err
		}
	}

	// Shell associations may use COM handlers that require an STA.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED|windows.COINIT_DISABLE_OLE1DDE); err != nil &&
		err != syscall.Errno(windows.S_FALSE) {
		return fmt.Errorf("初始化 Windows Shell 失败: %w", err)
	}
	defer windows.CoUninitialize()
	return windows.ShellExecute(0, verb, file, nil, dir, windows.SW_SHOWNORMAL)
}
