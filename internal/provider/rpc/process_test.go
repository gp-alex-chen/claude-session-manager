package rpc

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// The owned child writes a marker only after stdin EOF. No CLI or user
// directory is involved, and the ready line makes shutdown deterministic.
func TestProcessFixture(t *testing.T) {
	path := os.Getenv("THEONE_RPC_TEST_MARKER")
	if path == "" {
		return
	}
	fmt.Println("ready")
	if _, err := io.Copy(io.Discard, os.Stdin); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("EOF"), 0600); err != nil {
		t.Fatal(err)
	}
	os.Exit(0)
}

func startProcessFixture(t *testing.T) (*ProcessConn, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	t.Cleanup(cancel)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "eof")
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestProcessFixture$")
	cmd.Env = append(os.Environ(), "THEONE_RPC_TEST_MARKER="+path)
	cmd.Stderr = io.Discard
	process, err := StartProcess(cmd)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = process.Abort() })
	if line, err := bufio.NewReader(process).ReadString('\n'); err != nil || line != "ready\n" {
		t.Fatal("child did not become ready", line, err)
	}
	return process, path
}

func TestProcessConnGracefulClose(t *testing.T) {
	p, marker := startProcessFixture(t)
	if p.PID() <= 0 {
		t.Fatal("no started process")
	}
	if err := p.Close(); err != nil || !p.Exited() {
		t.Fatal("close did not reap process", err)
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "EOF" {
		t.Fatal("close did not allow graceful EOF shutdown", err)
	}
	if err := p.Abort(); err != nil {
		t.Fatal(err)
	}
}

func TestProcessConnCloseAndAbortRetireOnce(t *testing.T) {
	p, _ := startProcessFixture(t)
	var wg sync.WaitGroup
	for _, retire := range []func() error{p.Close, p.Abort, p.Close, p.Abort} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := retire(); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if !p.Exited() {
		t.Fatal("retirement returned before process was reaped")
	}
}
