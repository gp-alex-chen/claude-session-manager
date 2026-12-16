//go:build windows

package reviewfs

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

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

func TestLegacyPublicationRejectsRedirectedDirectory(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	makeReviewJunction(t, filepath.Join(root, "review-materials"), outside)
	if dir, err := OpenLegacy(root, "legacy", true); err == nil {
		dir.Close()
		t.Fatal("legacy publication followed a reparse point")
	}
	if entries, err := os.ReadDir(outside); err != nil || len(entries) != 0 {
		t.Fatal("automatic publication created redirected material", err)
	}
}

func TestReportPublicationDoesNotReadRedirectedReceiptOrReport(t *testing.T) {
	const id, body = "fixture", "outside report"
	hash := sha256.Sum256([]byte(body))
	receipt, _ := json.Marshal(map[string]string{"reviewId": id, "sha256": hex.EncodeToString(hash[:])})
	for _, linked := range []string{"report.md", ReportReceiptName} {
		t.Run(linked, func(t *testing.T) {
			root, outside := t.TempDir(), t.TempDir()
			if err := Ensure(root, id, true); err != nil {
				t.Fatal(err)
			}
			for name, data := range map[string][]byte{"report.md": []byte(body), ReportReceiptName: receipt} {
				path, _ := Path(root, id, name)
				if name == linked {
					target := filepath.Join(outside, name)
					if err := os.WriteFile(target, data, 0600); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(target, path); err != nil {
						t.Skipf("Windows file symlink unavailable: %v", err)
					}
				} else if err := os.WriteFile(path, data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			dir, err := Open(root, id, false)
			if err != nil {
				t.Fatal(err)
			}
			defer dir.Close()
			publication, err := ReadReportPublication(dir, id)
			if err == nil || publication.Body != "" {
				t.Fatal("redirected material accepted as an automatic delivery", publication, err)
			}
		})
	}
}

func TestWriteRefWritesGitIgnoreRefreshesAndRejectsRedirects(t *testing.T) {
	root := t.TempDir()
	path, err := WriteRef(root, "codex-01900000-0000-7000-8000-000000000001.md", "first longer snapshot body\n")
	if err != nil {
		t.Fatal(err)
	}
	wantPath := filepath.Join(root, ".theone", "refs", "codex-01900000-0000-7000-8000-000000000001.md")
	if path != wantPath {
		t.Fatalf("path = %q, want %q", path, wantPath)
	}
	gitignore, err := os.ReadFile(filepath.Join(root, ".theone", "refs", ".gitignore"))
	if err != nil || string(gitignore) != "*\n" {
		t.Fatalf(".gitignore = %q, err = %v", string(gitignore), err)
	}
	// Refresh with shorter content must truncate cleanly without trailing bytes.
	if _, err := WriteRef(root, "codex-01900000-0000-7000-8000-000000000001.md", "short\n"); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != "short\n" {
		t.Fatalf("refreshed ref = %q, err = %v", string(got), err)
	}
	// Invalid names and .gitignore itself must be rejected.
	for _, bad := range []string{"", ".", "..", "a/b.md", "a:b.md", ".gitignore", ".GITIGNORE"} {
		if _, err := WriteRef(root, bad, "x"); err == nil {
			t.Fatalf("unsafe ref name %q accepted", bad)
		}
	}
	if _, err := WriteRef("relative-root", "ok.md", "x"); err == nil {
		t.Fatal("relative root accepted")
	}

	// Junction at .theone or .theone/refs must be rejected without writing outside.
	outside := t.TempDir()
	junctionRoot := t.TempDir()
	makeReviewJunction(t, filepath.Join(junctionRoot, ".theone"), outside)
	if _, err := WriteRef(junctionRoot, "safe.md", "escape"); err == nil {
		t.Fatal("junction at .theone accepted")
	}
	if entries, err := os.ReadDir(outside); err != nil || len(entries) != 0 {
		t.Fatalf("wrote into redirected .theone: entries=%v err=%v", entries, err)
	}

	refsJunctionRoot := t.TempDir()
	if err := os.Mkdir(filepath.Join(refsJunctionRoot, ".theone"), 0700); err != nil {
		t.Fatal(err)
	}
	makeReviewJunction(t, filepath.Join(refsJunctionRoot, ".theone", "refs"), outside)
	if _, err := WriteRef(refsJunctionRoot, "safe.md", "escape"); err == nil {
		t.Fatal("junction at .theone/refs accepted")
	}
	if entries, err := os.ReadDir(outside); err != nil || len(entries) != 0 {
		t.Fatalf("wrote into redirected .theone/refs: entries=%v err=%v", entries, err)
	}

	// Symlink target file must not be followed or truncated.
	outsideFile := filepath.Join(t.TempDir(), "outside.md")
	if err := os.WriteFile(outsideFile, []byte("keep-intact"), 0600); err != nil {
		t.Fatal(err)
	}
	symPath := filepath.Join(root, ".theone", "refs", "symlink.md")
	if err := os.Symlink(outsideFile, symPath); err != nil {
		t.Skipf("Windows symlink creation unavailable: %v", err)
	}
	if _, err := WriteRef(root, "symlink.md", "overwrite"); err == nil {
		t.Fatal("symlink ref file accepted")
	}
	outsideBody, err := os.ReadFile(outsideFile)
	if err != nil || string(outsideBody) != "keep-intact" {
		t.Fatalf("outside symlink target changed: %q err=%v", string(outsideBody), err)
	}
}

func TestReportPublicationSupportsMinimalReceiptAndLegacySHA256(t *testing.T) {
	const id = "minimal-receipt"
	root := t.TempDir()
	if err := Ensure(root, id, true); err != nil {
		t.Fatal(err)
	}
	reportPath, _ := Path(root, id, "report.md")
	receiptPath, _ := Path(root, id, ReportReceiptName)

	v1 := "\ufeff# Report V1\n"
	if err := os.WriteFile(reportPath, []byte(v1), 0600); err != nil {
		t.Fatal(err)
	}
	t1 := time.Date(2026, 12, 16, 14, 0, 0, 0, time.UTC)
	if err := os.Chtimes(reportPath, t1, t1); err != nil {
		t.Fatal(err)
	}

	dir, err := Open(root, id, false)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()

	// Explicit ready=false must not confirm delivery.
	if err := os.WriteFile(receiptPath, []byte(`{"reviewId":"`+id+`","ready":false}`), 0600); err != nil {
		t.Fatal(err)
	}
	if pub, err := ReadReportPublication(dir, id); err != nil || pub.Body != "" {
		t.Fatalf("ready=false accepted: %+v %v", pub, err)
	}

	// Minimal receipt confirms delivery and computes actual report SHA-256 internally.
	if err := os.WriteFile(receiptPath, []byte(`{"reviewId":"`+id+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(receiptPath, t1, t1); err != nil {
		t.Fatal(err)
	}
	pub, err := ReadReportPublication(dir, id)
	wantV1 := sha256.Sum256([]byte(v1))
	if err != nil || pub.Body != "# Report V1\n" || pub.SHA256 != hex.EncodeToString(wantV1[:]) {
		t.Fatalf("minimal receipt failed: %+v %v", pub, err)
	}

	// Modifying report.md without refreshing minimal receipt must not confirm the draft.
	v2 := "# Report V2 draft\n"
	if err := os.WriteFile(reportPath, []byte(v2), 0600); err != nil {
		t.Fatal(err)
	}
	t2 := t1.Add(2 * time.Second)
	if err := os.Chtimes(reportPath, t2, t2); err != nil {
		t.Fatal(err)
	}
	if pub, err := ReadReportPublication(dir, id); err != nil || pub.Body != "" {
		t.Fatalf("stale minimal receipt accepted newer report: %+v %v", pub, err)
	}

	// Rewriting receipt with mtime >= report.md confirms V2.
	if err := os.WriteFile(receiptPath, []byte(`{"reviewId":"`+id+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(receiptPath, t2, t2); err != nil {
		t.Fatal(err)
	}
	pub, err = ReadReportPublication(dir, id)
	wantV2 := sha256.Sum256([]byte(v2))
	if err != nil || pub.Body != v2 || pub.SHA256 != hex.EncodeToString(wantV2[:]) {
		t.Fatalf("refreshed minimal receipt failed: %+v %v", pub, err)
	}

	// Legacy receipt carrying invalid or mismatched sha256 is still rejected.
	if err := os.WriteFile(receiptPath, []byte(`{"reviewId":"`+id+`","sha256":"not-hex"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if pub, err := ReadReportPublication(dir, id); err != nil || pub.Body != "" {
		t.Fatalf("malformed legacy sha256 accepted: %+v %v", pub, err)
	}
	if err := os.WriteFile(receiptPath, []byte(`{"reviewId":"`+id+`","sha256":"`+hex.EncodeToString(wantV1[:])+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if pub, err := ReadReportPublication(dir, id); err != nil || pub.Body != "" {
		t.Fatalf("mismatched legacy sha256 accepted: %+v %v", pub, err)
	}
}
