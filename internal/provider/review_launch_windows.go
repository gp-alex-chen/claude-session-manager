package provider

import (
	"errors"
	"strings"
	"unicode/utf16"

	"golang.org/x/sys/windows"
)

// The result goes directly to ConPTY/CreateProcess, never to a command shell.
// Validate the exact encoded string that will be used to create the process.
func ReviewCommandLine(launch ReviewLaunch) (string, error) {
	if launch.Executable == "" || strings.ContainsRune(launch.Executable, 0) {
		return "", errors.New("审核程序路径无效")
	}
	for _, arg := range launch.Args {
		if strings.ContainsRune(arg, 0) {
			return "", errors.New("审核参数包含无效字符")
		}
	}
	command := windows.ComposeCommandLine(append([]string{launch.Executable}, launch.Args...))
	if len(utf16.Encode([]rune(command)))+1 > 32767 {
		return "", errors.New("审核内容及启动参数超过 Windows 命令行长度限制，请缩短审核要求")
	}
	return command, nil
}
