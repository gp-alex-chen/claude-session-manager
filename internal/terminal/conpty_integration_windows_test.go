//go:build windows && integration

package terminal

import (
	"encoding/base64"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/UserExistsError/conpty"
)

func TestPtyRefNoDoubleClose(t *testing.T) {
	p, err := conpty.Start(`cmd /c echo INTEGRATION & ping -n 5 127.0.0.1 >nul`, conpty.ConPtyDimensions(120, 32), conpty.ConPtyWorkDir(`C:\`))
	if err != nil {
		t.Fatal(err)
	}
	r := &ptyRef{pty: p}
	done := make(chan struct{})
	go func() {
		buf := make([]byte, 8192)
		for {
			if _, err := r.pty.Read(buf); err != nil {
				break
			}
		}
		r.Close()
		close(done)
	}()
	time.Sleep(200 * time.Millisecond)
	r.Close()
	r.Close()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("reader did not exit after idempotent close")
	}
}

func TestConPtyManagerDetectsNaturalExitAndExitCodes(t *testing.T) {
	cases := []struct {
		name         string
		cmdLine      string
		wantCode     uint32
		wantMarker   string
		requiresPwsh bool
	}{
		{
			name:       "cmd-normal-exit",
			cmdLine:    `cmd /c "echo CONPTY_EXIT_OK & exit /b 0"`,
			wantCode:   0,
			wantMarker: "CONPTY_EXIT_OK",
		},
		{
			name:       "cmd-nonzero-exit",
			cmdLine:    `cmd /c "echo CONPTY_EXIT_42 & exit /b 42"`,
			wantCode:   42,
			wantMarker: "CONPTY_EXIT_42",
		},
		{
			name:       "cmd-exit-code-259",
			cmdLine:    `cmd /c "echo CONPTY_EXIT_259 & exit /b 259"`,
			wantCode:   259,
			wantMarker: "CONPTY_EXIT_259",
		},
		{
			name:         "pwsh-access-violation-exit",
			cmdLine:      `pwsh -NoLogo -NoProfile -Command "$global:LASTEXITCODE = $null; Write-Output CONPTY_CRASH_MARKER; cmd /c exit -1073741819; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (-not $?) { exit 1 }"`,
			wantCode:     0xC0000005,
			wantMarker:   "CONPTY_CRASH_MARKER",
			requiresPwsh: true,
		},
		{
			name:         "pwsh-missing-command-exits-nonzero",
			cmdLine:      `pwsh -NoLogo -NoProfile -Command "$global:LASTEXITCODE = $null; __theone_missing_cmd_fixture__; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (-not $?) { exit 1 }"`,
			wantCode:     1,
			requiresPwsh: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.requiresPwsh {
				if _, err := exec.LookPath("pwsh"); err != nil {
					t.Skip("pwsh unavailable")
				}
			}
			var mu sync.Mutex
			var out strings.Builder
			exits := make(chan ExitInfo, 2)
			m := NewManager(Callbacks{
				Data: func(_ string, b64 string) {
					raw, _ := base64.StdEncoding.DecodeString(b64)
					mu.Lock()
					out.Write(raw)
					mu.Unlock()
				},
				Exit: func(_ string, info ExitInfo) {
					exits <- info
				},
			}, nil)
			defer m.CloseAll()

			if err := m.Start(tc.name, tc.cmdLine, `C:\`); err != nil {
				t.Fatal(err)
			}
			select {
			case info := <-exits:
				if !info.HasCode || info.Killed || info.Code != tc.wantCode {
					t.Fatalf("exit info = %+v (hex 0x%08X), want code 0x%08X", info, info.Code, tc.wantCode)
				}
			case <-time.After(15 * time.Second):
				t.Fatal("ConPTY process exit was not detected automatically")
			}
			if m.IsRunning(tc.name) {
				t.Fatal("terminal stayed running after natural exit")
			}
			if open := m.OpenIDs(); len(open) != 0 {
				t.Fatalf("OpenIDs after natural exit = %v, want empty", open)
			}
			select {
			case extra := <-exits:
				t.Fatalf("unexpected duplicate exit event: %+v", extra)
			case <-time.After(40 * time.Millisecond):
			}
			if tc.wantMarker != "" {
				mu.Lock()
				got := out.String()
				mu.Unlock()
				if !strings.Contains(got, tc.wantMarker) {
					t.Fatalf("trailing output lost before close; got %q", got)
				}
			}
		})
	}
}
