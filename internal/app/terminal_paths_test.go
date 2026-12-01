package app

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"testing"
)

func TestOpenTerminalPath(t *testing.T) {
	project := t.TempDir()
	parent := filepath.Join(project, "outputs", "portable")
	file := filepath.Join(parent, "试用 build.exe")
	if err := os.MkdirAll(parent, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	fileURL := (&url.URL{Scheme: "file", Path: "/" + filepath.ToSlash(file)}).String()

	for _, tc := range []struct{ name, dir, target, action, want string }{
		{"relative file", project, "outputs/portable/试用 build.exe", "open", "file:" + file},
		{"relative file with line and column", project, "outputs/portable/试用 build.exe:316:5", "open", "vscode:" + file + ":316:5"},
		{"file URI", "", fileURL, "open", "file:" + file},
		{"file URI with line range", "", fileURL + "#L316-L330", "open", "vscode:" + file + ":316:1"},
		{"file URI with line and column", "", fileURL + "#L316C6", "open", "vscode:" + file + ":316:6"},
		{"file URI with suffix before an inferred label", "", fileURL + ":316:5#L40", "open", "vscode:" + file + ":316:5"},
		{"file URI with an unrelated fragment", "", fileURL + "#summary", "open", "file:" + file},
		{"absolute file parent", "", file, "folder", "dir:" + parent},
		{"absolute file parent with line range", "", file + ":316–330", "folder", "dir:" + parent},
		{"direct directory", project, `outputs\portable`, "open", "dir:" + parent},
		{"open folder on directory", project, "outputs/portable", "folder", "dir:" + parent},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls []string
			open := func(target terminalPath) error {
				if target.line > 0 {
					calls = append(calls, "vscode:"+target.gotoArgument())
				} else {
					calls = append(calls, "file:"+target.path)
				}
				return nil
			}
			folder := func(path string) error { calls = append(calls, "dir:"+path); return nil }
			if err := openTerminalPath(tc.dir, tc.target, tc.action, open, folder); err != nil {
				t.Fatal(err)
			}
			if len(calls) != 1 || calls[0] != tc.want {
				t.Fatalf("opened %v, want %q", calls, tc.want)
			}
		})
	}

	for _, tc := range []struct{ dir, target, action string }{
		{"", "outputs/portable", "open"},
		{`\\server\share`, "outputs/portable", "open"},
		{project, `\\server\share\file.exe`, "open"},
		{project, `\\.\NUL`, "open"},
		{project, "file://server/share/test.exe", "open"},
		{project, "file:///outputs/portable", "open"},
		{project, `C:build.exe`, "open"},
		{project, `\outputs\portable`, "open"},
		{project, "outputs/portable/CON.txt", "open"},
		{project, file + ":stream", "open"},
		{project, file + ":0", "open"},
		{project, file + ":316:0", "open"},
		{project, fileURL + "#L2147483648", "open"},
		{project, "https://example.com/file.exe", "open"},
		{project, "outputs/missing.exe", "folder"},
		{project, file, "other"},
	} {
		t.Run(fmt.Sprintf("deny %q (%s)", tc.target, tc.action), func(t *testing.T) {
			unexpected := func(path string) error { t.Fatalf("unexpected launch %q", path); return nil }
			unexpectedFile := func(target terminalPath) error { return unexpected(target.path) }
			if err := openTerminalPath(tc.dir, tc.target, tc.action, unexpectedFile, unexpected); err == nil {
				t.Fatal("expected an error")
			}
		})
	}
}

func TestFindVSCodeFromLauncherOrUserInstall(t *testing.T) {
	root := t.TempDir()
	appData := filepath.Join(root, "AppData")
	installed := filepath.Join(appData, "Programs", "Microsoft VS Code", "Code.exe")
	portable := filepath.Join(root, "Portable VS Code", "Code.exe")
	launcher := filepath.Join(filepath.Dir(portable), "bin", "code.cmd")
	for _, path := range []string{installed, portable, launcher} {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("fixture"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("LOCALAPPDATA", appData)
	t.Setenv("PATH", filepath.Dir(launcher))
	if got := findVSCode(); got != portable {
		t.Fatalf("expected the PATH launcher's Code.exe %q, got %q", portable, got)
	}
	t.Setenv("PATH", root)
	if got := findVSCode(); got != installed {
		t.Fatalf("expected the user installation %q, got %q", installed, got)
	}
}
