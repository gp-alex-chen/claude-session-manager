//go:build windows

package winproc

import (
	"os"
	"os/exec"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Job owns all attached processes and their descendants. Closing its handle
// kills the entire tree. The mutex prevents cancellation racing attachment or
// termination from using a previously closed (and potentially reused) handle.
type Job struct {
	mu     sync.Mutex
	handle windows.Handle
}

func NewJob() (*Job, error) {
	h, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, err
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(h, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		_ = windows.CloseHandle(h)
		return nil, err
	}
	return &Job{handle: h}, nil
}

func (j *Job) AttachPID(pid int) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.handle == 0 {
		return os.ErrClosed
	}
	h, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	return windows.AssignProcessToJobObject(j.handle, h)
}

func (j *Job) Terminate(exitCode uint32) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.handle == 0 {
		return os.ErrClosed
	}
	return windows.TerminateJobObject(j.handle, exitCode)
}

func (j *Job) Close() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.handle == 0 {
		return nil
	}
	h := j.handle
	j.handle = 0
	return windows.CloseHandle(h)
}

// ConfigureHidden suppresses console allocation for pipe-based GUI helpers.
func ConfigureHidden(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_NO_WINDOW
}

var resumeProcess = windows.NewLazySystemDLL("ntdll.dll").NewProc("NtResumeProcess")

func resumePID(pid int) error {
	process, err := windows.OpenProcess(windows.PROCESS_SUSPEND_RESUME, false, uint32(pid))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(process)
	result, _, _ := resumeProcess.Call(uintptr(process))
	if result != 0 {
		return &ResumeError{Status: result}
	}
	return nil
}

// Per-launch operations also let tests inject failures and synchronize
// cancellation between Start, assignment and resume without global hooks.
type startupOps struct {
	newJob func() (*Job, error)
	attach func(*Job, int) error
	resume func(int) error
}

func defaultStartupOps() startupOps {
	return startupOps{NewJob, (*Job).AttachPID, resumePID}
}

// startSuspended binds the process to a kill-on-close job before any of its
// code can run. On every failure after Start, kill and reap the owned process.
func startSuspended(cmd *exec.Cmd, cancel func(*Job, *exec.Cmd) error, ops startupOps) (*Job, error) {
	job, err := ops.newJob()
	if err != nil {
		return nil, err
	}
	ConfigureHidden(cmd)
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_SUSPENDED
	if cmd.Cancel != nil {
		cmd.Cancel = func() error { return cancel(job, cmd) }
	}
	if err := cmd.Start(); err != nil {
		_ = job.Close()
		return nil, err
	}
	fail := func(err error) (*Job, error) {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		_ = job.Close()
		return nil, err
	}
	if err := ops.attach(job, cmd.Process.Pid); err != nil {
		return fail(err)
	}
	if err := ops.resume(cmd.Process.Pid); err != nil {
		return fail(err)
	}
	return job, nil
}

func cancelByClosing(job *Job, cmd *exec.Cmd) error {
	_ = job.Close()
	// Cancellation can arrive before job assignment has completed.
	return cmd.Process.Kill()
}

func cancelByTerminating(job *Job, cmd *exec.Cmd) error {
	err := job.Terminate(1)
	killErr := cmd.Process.Kill()
	if err != nil {
		return killErr
	}
	return nil
}

// StartSuspendedInJob starts an asynchronous owned process. The caller must
// Wait and call the idempotent stop function, including on normal process exit.
func StartSuspendedInJob(cmd *exec.Cmd) (stop func(), err error) {
	job, err := startSuspended(cmd, cancelByClosing, defaultStartupOps())
	if err != nil {
		return nil, err
	}
	return func() { _ = job.Close() }, nil
}

// RunSuspendedInJob retains the synchronous cancellation order: terminate the
// entire job, then always try to kill the process in case assignment raced.
func RunSuspendedInJob(cmd *exec.Cmd) error {
	job, err := startSuspended(cmd, cancelByTerminating, defaultStartupOps())
	if err != nil {
		return err
	}
	defer job.Close()
	return cmd.Wait()
}
