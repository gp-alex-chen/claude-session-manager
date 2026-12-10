//go:build windows

package reviewfs

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func makeReviewJunction(t *testing.T, link, target string) {
	t.Helper()
	if err := os.Mkdir(link, 0700); err != nil {
		t.Fatal(err)
	}
	sub, _ := windows.UTF16FromString(`\??\` + target)
	printName, _ := windows.UTF16FromString(target)
	data := make([]byte, 16+2*(len(sub)+len(printName)))
	binary.LittleEndian.PutUint32(data, 0xa0000003)
	binary.LittleEndian.PutUint16(data[4:], uint16(len(data)-8))
	binary.LittleEndian.PutUint16(data[10:], uint16((len(sub)-1)*2))
	binary.LittleEndian.PutUint16(data[12:], uint16(len(sub)*2))
	binary.LittleEndian.PutUint16(data[14:], uint16((len(printName)-1)*2))
	for i, v := range append(sub, printName...) {
		binary.LittleEndian.PutUint16(data[16+i*2:], v)
	}
	name, _ := windows.UTF16PtrFromString(link)
	handle, err := windows.CreateFile(name, windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(handle)
	var returned uint32
	if err = windows.DeviceIoControl(handle, windows.FSCTL_SET_REPARSE_POINT, &data[0], uint32(len(data)), nil, 0, &returned, nil); err != nil {
		t.Fatal(err)
	}
}

func TestProjectReviewRejectsJunctionAndPinsOwnedDirectories(t *testing.T) {
	outside, root := t.TempDir(), t.TempDir()
	makeReviewJunction(t, filepath.Join(root, ".theone"), outside)
	if err := Ensure(root, "junction", true); err == nil {
		t.Fatal("junction outside project accepted")
	}
	if entries, err := os.ReadDir(outside); err != nil || len(entries) != 0 {
		t.Fatal("wrote into redirected directory", err)
	}
	root = t.TempDir()
	path, err := Path(root, "junction", "report.md")
	if err != nil {
		t.Fatal(err)
	}
	directory, err := Open(root, "junction", true)
	if err != nil {
		t.Fatal(err)
	}
	defer directory.Close()
	dir := filepath.Dir(path)
	if err = os.Rename(dir, dir+"-replaced"); err != nil {
		t.Fatal(err)
	}
	makeReviewJunction(t, dir, outside)
	file, err := directory.OpenFile("feedback-fixture.md", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = file.WriteString("stay in checked directory"); err != nil {
		file.Close()
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	if err = directory.CheckLocation(); err == nil {
		t.Fatal("replaced directory was accepted")
	}
	if entries, err := os.ReadDir(outside); err != nil || len(entries) != 0 {
		t.Fatal("relative file write followed replacement junction", err)
	}
	actual, err := os.ReadFile(filepath.Join(dir+"-replaced", "feedback-fixture.md"))
	if err != nil || string(actual) != "stay in checked directory" {
		t.Fatal("write escaped pinned directory", err)
	}
	directory.Close()
	directory.Close()
	if _, err := directory.OpenFile("report.md", false); !errors.Is(err, os.ErrClosed) {
		t.Fatal("closed handle accepted", err)
	}
}

func TestReviewFSPathRejectsInvalidComponents(t *testing.T) {
	root := t.TempDir()
	want := filepath.Join(root, ".theone", "reviews", "safe-id", "report.md")
	if got, err := Path(root, "safe-id", "report.md"); err != nil || got != want {
		t.Fatal(got, err)
	}
	for _, tc := range [][3]string{{"relative", "safe-id", "report.md"}, {root, "../other", "report.md"}, {root, "safe-id", ".."}, {root, "safe-id", "."}, {root, "safe-id", ""}, {root, "safe-id", "a/b"}, {root, "safe-id", "a:b"}} {
		if _, err := Path(tc[0], tc[1], tc[2]); err == nil {
			t.Fatal("unsafe path component accepted", tc[1], tc[2])
		}
	}
}

func TestReviewFSExclusiveWriteAndBOMConfirmation(t *testing.T) {
	root := t.TempDir()
	body := "fixture report"
	raw := "\ufeff" + body
	path, err := Write(root, "fixture", "report.md", raw)
	if err != nil {
		t.Fatal(err)
	}
	if same, err := Write(root, "fixture", "report.md", raw); err != nil || same != path {
		t.Fatal(same, err)
	}
	if _, err := Write(root, "fixture", "report.md", "different body"); err == nil {
		t.Fatal("existing material overwritten")
	}
	dir, err := Open(root, "fixture", false)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	f, err := dir.OpenFile("report.md", false)
	if err != nil {
		t.Fatal(err)
	}
	text, err := ReadReportText(f, dir)
	if err != nil || text != body {
		t.Fatal(text, err)
	}
	f, err = dir.OpenFile("report.md", false)
	if err != nil {
		t.Fatal(err)
	}
	confirmed, err := ConfirmReport(f, dir, body)
	f.Close()
	digest := sha256.Sum256([]byte(raw))
	if err != nil || confirmed.Hash != hex.EncodeToString(digest[:]) || confirmed.Size != int64(len(raw)) {
		t.Fatal(confirmed, err)
	}
	f, err = dir.OpenFile("report.md", false)
	if err != nil {
		t.Fatal(err)
	}
	_, err = ConfirmReport(f, dir, "changed report")
	f.Close()
	if err == nil {
		t.Fatal("changed version accepted")
	}
}

func TestReviewFSRejectsMaterialSymlink(t *testing.T) {
	root := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside.md")
	if err := os.WriteFile(outside, []byte("outside"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := Ensure(root, "symlink", true); err != nil {
		t.Fatal(err)
	}
	path, _ := Path(root, "symlink", "report.md")
	if err := os.Symlink(outside, path); err != nil {
		t.Skipf("Windows symlink creation unavailable: %v", err)
	}
	dir, err := Open(root, "symlink", false)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	if f, err := dir.OpenFile("report.md", false); err == nil {
		f.Close()
		t.Fatal("material symlink accepted")
	}
	if _, err := Write(root, "symlink", "report.md", "overwrite"); err == nil {
		t.Fatal("symlink write accepted")
	}
	body, err := os.ReadFile(outside)
	if err != nil || string(body) != "outside" {
		t.Fatal("outside file changed", err)
	}
}
