//go:build windows

package winwatch

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func awaitChange(t *testing.T, changes <-chan struct{}) {
	t.Helper()
	select {
	case _, ok := <-changes:
		if !ok {
			t.Fatal("watch ended before directory change")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("directory change was not observed")
	}
}
func awaitClosed(t *testing.T, changes <-chan struct{}) {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case _, ok := <-changes:
			if !ok {
				return
			}
		case <-deadline:
			t.Fatal("watch cancellation did not reap and close")
		}
	}
}
func TestWatchDirObservesAtomicReplacementAndCancelsPendingIO(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "snapshot.json")
	if err := os.WriteFile(path, []byte("before"), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	changes, err := WatchDir(ctx, root, func(name string) bool { return strings.EqualFold(name, "snapshot.json") })
	if err != nil {
		t.Fatal(err)
	}
	// The first request is already armed when WatchDir returns, including when
	// a writer immediately stages and renames its new document.
	temp := filepath.Join(root, ".staging-fixture")
	if err := os.WriteFile(temp, []byte("after"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(temp, path); err != nil {
		t.Fatal(err)
	}
	awaitChange(t, changes)
	if data, err := os.ReadFile(path); err != nil || string(data) != "after" {
		t.Fatal(string(data), err)
	}
	cancel()
	awaitClosed(t, changes)
}
func TestWatchDirRecursiveMatchesDescendantFiles(t *testing.T) {
	root := t.TempDir()
	child := filepath.Join(root, "project", "nested")
	if err := os.MkdirAll(child, 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	names := make(chan string, 16)
	changes, err := WatchDir(ctx, root, func(name string) bool {
		if strings.HasSuffix(strings.ToLower(name), ".jsonl") {
			select {
			case names <- name:
			default:
			}
			return true
		}
		return false
	}, Options{Recursive: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(child, "chat.jsonl"), []byte("synthetic"), 0600); err != nil {
		t.Fatal(err)
	}
	awaitChange(t, changes)
	select {
	case name := <-names:
		if name != filepath.Join("project", "nested", "chat.jsonl") {
			t.Fatal("unexpected relative name", name)
		}
	default:
		t.Fatal("match did not receive descendant filename")
	}
	cancel()
	awaitClosed(t, changes)
}
func TestWatchDirCancellationWithoutActivityReleasesPinnedPendingRequests(t *testing.T) {
	for range 5 {
		root := filepath.Join(t.TempDir(), "watched")
		if err := os.Mkdir(root, 0700); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		changes, err := WatchDir(ctx, root, func(string) bool { return false })
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		runtime.GC() // Outstanding kernel I/O still owns the pinned request/buffer.
		cancel()
		awaitClosed(t, changes)
		if err := os.Remove(root); err != nil {
			t.Fatal("directory remained owned after channel close", err)
		}
	}
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if changes, err := WatchDir(cancelled, t.TempDir(), nil); err == nil || changes != nil {
		t.Fatal("cancelled registration created a watch", err)
	}
	if changes, err := WatchDir(context.Background(), filepath.Join(t.TempDir(), "missing"), nil); err == nil || changes != nil {
		t.Fatal("missing directory registration succeeded", err)
	}
}
func TestWatchDirObservesDirectoryRenameWithDirNamesOption(t *testing.T) {
	root := t.TempDir()
	child := filepath.Join(root, "dist")
	renamed := filepath.Join(root, "dist-old")
	if err := os.Mkdir(child, 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	changes, err := WatchDir(ctx, root, func(name string) bool {
		return strings.EqualFold(name, "dist")
	}, Options{DirNames: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(child, renamed); err != nil {
		t.Fatal(err)
	}
	awaitChange(t, changes)
	cancel()
	awaitClosed(t, changes)
}
