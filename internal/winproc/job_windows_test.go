//go:build windows

package winproc

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestJobKillOnCloseAndIdempotentClose(t *testing.T) {
	job, err := NewJob()
	if err != nil {
		t.Fatal(err)
	}
	defer job.Close()
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	if err := windows.QueryInformationJobObject(job.handle, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)), nil); err != nil {
		t.Fatal(err)
	}
	if info.BasicLimitInformation.LimitFlags&windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE == 0 {
		t.Fatal("job must kill its process tree when the handle closes")
	}
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := job.Close(); err != nil {
				t.Errorf("Close: %v", err)
			}
		}()
	}
	wg.Wait()
	if err := job.AttachPID(os.Getpid()); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("attach to closed job: %v", err)
	}
	if err := job.Terminate(1); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("terminate closed job: %v", err)
	}
}

func TestConfigureHiddenPreservesAttributes(t *testing.T) {
	cmd := exec.Command("fixture")
	attr := &syscall.SysProcAttr{CreationFlags: windows.CREATE_NEW_PROCESS_GROUP}
	cmd.SysProcAttr = attr
	ConfigureHidden(cmd)
	if cmd.SysProcAttr != attr || !attr.HideWindow || attr.CreationFlags != windows.CREATE_NO_WINDOW|windows.CREATE_NEW_PROCESS_GROUP {
		t.Fatalf("unrelated attributes lost: %+v", cmd.SysProcAttr)
	}
}

// The fixture uses a pipe handshake; no real CLI or timed sleep is needed.
func TestWinprocFixture(t *testing.T) {
	if len(os.Args) < 2 {
		return
	}
	switch os.Args[len(os.Args)-1] {
	case "--winproc-child":
		event, err := windows.CreateEvent(nil, 1, 0, nil)
		if err != nil {
			os.Exit(20)
		}
		fmt.Fprintln(os.Stdout, os.Getpid())
		// The descendant does not exit when the root's pipes close.
		_, _ = windows.WaitForSingleObject(event, windows.INFINITE)
		os.Exit(0)
	case "--winproc-tree", "--winproc-tree-exit":
		exe, err := os.Executable()
		if err != nil {
			os.Exit(20)
		}
		child := exec.Command(exe, "-test.run=^TestWinprocFixture$", "--", "--winproc-child")
		pipe, err := child.StdoutPipe()
		if err != nil || child.Start() != nil {
			os.Exit(21)
		}
		var pid uint32
		if _, err := fmt.Fscan(pipe, &pid); err != nil {
			os.Exit(22)
		}
		_ = pipe.Close()
		fmt.Fprintln(os.Stdout, pid)
		if os.Args[len(os.Args)-1] == "--winproc-tree-exit" {
			var buf [1]byte
			_, _ = os.Stdin.Read(buf[:])
			os.Exit(0)
		}
		_ = child.Wait()
		os.Exit(0)
	}
}

func TestRunSuspendedInJobCleansDescendantsOnNormalExit(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestWinprocFixture$", "--", "--winproc-tree-exit")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdin.Close()
	done := make(chan error, 1)
	go func() { done <- RunSuspendedInJob(cmd) }()
	var pid uint32
	if _, err := fmt.Fscan(stdout, &pid); err != nil {
		t.Fatal("child did not report readiness:", err)
	}
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(handle)
	if _, err := stdin.Write([]byte{1}); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal("root did not exit normally:", err)
	}
	if status, err := windows.WaitForSingleObject(handle, 3000); err != nil || status != windows.WAIT_OBJECT_0 {
		t.Fatalf("descendant survived normal root exit: %v %v", status, err)
	}
}

func TestStartSuspendedInJobKillsDescendants(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestWinprocFixture$", "--", "--winproc-tree")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stop, err := StartSuspendedInJob(cmd)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		stop()
		_ = cmd.Wait()
	}()
	var pid uint32
	if _, err := fmt.Fscan(stdout, &pid); err != nil {
		t.Fatal("child did not report readiness:", err)
	}
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(handle)
	stop()
	stop()
	if status, err := windows.WaitForSingleObject(handle, 3000); err != nil || status != windows.WAIT_OBJECT_0 {
		t.Fatalf("descendant survived job close: %v %v", status, err)
	}
}

func TestSuspendedCommandsPreCancelled(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestWinprocFixture$")
	if stop, err := StartSuspendedInJob(cmd); stop != nil || !errors.Is(err, context.Canceled) || cmd.Process != nil {
		t.Fatalf("cancelled start: process=%v err=%v", cmd.Process, err)
	}
	cmd = exec.CommandContext(ctx, exe, "-test.run=^TestWinprocFixture$")
	if err := RunSuspendedInJob(cmd); !errors.Is(err, context.Canceled) || cmd.Process != nil {
		t.Fatalf("cancelled run: process=%v err=%v", cmd.Process, err)
	}
}

func TestSuspendedStartupFailuresReapOwnedProcess(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	fixtureErr := errors.New("injected startup failure")
	for _, stage := range []string{"job", "start", "attach", "resume"} {
		t.Run(stage, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, exe, "-test.run=^TestWinprocFixture$")
			ops := defaultStartupOps()
			var created *Job
			ops.newJob = func() (*Job, error) {
				if stage == "job" {
					return nil, fixtureErr
				}
				var err error
				created, err = NewJob()
				return created, err
			}
			if stage == "start" {
				cmd.Path = t.TempDir()
			}
			if stage == "attach" {
				ops.attach = func(*Job, int) error { return fixtureErr }
				ops.resume = func(int) error {
					t.Error("resumed after failed assignment")
					return fixtureErr
				}
			}
			if stage == "resume" {
				ops.resume = func(int) error { return fixtureErr }
			}
			job, err := startSuspended(cmd, cancelByClosing, ops)
			if job != nil || err == nil || (stage != "start" && !errors.Is(err, fixtureErr)) {
				t.Fatalf("startup failure: job=%v err=%v", job, err)
			}
			if created != nil && created.handle != 0 {
				t.Fatal("job handle leaked")
			}
			started := stage == "attach" || stage == "resume"
			if started && cmd.ProcessState == nil || !started && cmd.Process != nil {
				t.Fatalf("incorrect process cleanup: started=%v state=%v process=%v", started, cmd.ProcessState, cmd.Process)
			}
		})
	}
}

func TestCancellationDuringSuspendedStartup(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, strategy := range []struct {
		name string
		fn   func(*Job, *exec.Cmd) error
	}{{"close", cancelByClosing}, {"terminate", cancelByTerminating}} {
		for _, stage := range []string{"attach", "resume"} {
			t.Run(strategy.name+"/"+stage, func(t *testing.T) {
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				cmd := exec.CommandContext(ctx, exe, "-test.run=^TestWinprocFixture$")
				cancelled := make(chan struct{})
				ops := defaultStartupOps()
				interrupt := func(pid int) error {
					handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
					if err != nil {
						return err
					}
					defer windows.CloseHandle(handle)
					cancel()
					select {
					case <-cancelled:
					case <-time.After(5 * time.Second):
						t.Error("cancel callback did not complete")
						return context.DeadlineExceeded
					}
					if status, err := windows.WaitForSingleObject(handle, 3000); err != nil || status != windows.WAIT_OBJECT_0 {
						t.Errorf("root survived cancellation before resume: %v %v", status, err)
					}
					return context.Canceled
				}
				if stage == "attach" {
					ops.attach = func(_ *Job, pid int) error { return interrupt(pid) }
					ops.resume = func(int) error {
						t.Error("resumed after cancelled assignment")
						return context.Canceled
					}
				} else {
					ops.resume = interrupt
				}
				job, err := startSuspended(cmd, func(job *Job, cmd *exec.Cmd) error {
					defer close(cancelled)
					return strategy.fn(job, cmd)
				}, ops)
				if job != nil || !errors.Is(err, context.Canceled) || cmd.ProcessState == nil {
					t.Fatalf("cancelled startup: job=%v state=%v err=%v", job, cmd.ProcessState, err)
				}
			})
		}
	}
}
