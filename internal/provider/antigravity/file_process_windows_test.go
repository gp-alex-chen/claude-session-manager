package antigravity

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/winproc"
	"golang.org/x/sys/windows"
)

func TestFileProcessChild(t *testing.T) {
	if os.Getenv("THEONE_FILE_PROCESS_CHILD") != "1" {
		return
	}
	fmt.Println("FILE_PROCESS_READY")
	bufio.NewScanner(os.Stdin).Scan()
	os.Exit(0)
}

func TestFileProcessGuardRejectsExitCreationAndForeignRoot(t *testing.T) {
	command := exec.Command(os.Args[0], "-test.run=^TestFileProcessChild$")
	command.Env = append(os.Environ(), "THEONE_FILE_PROCESS_CHILD=1")
	winproc.ConfigureHidden(command)
	output, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	input, err := command.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = command.Start(); err != nil {
		t.Fatal(err)
	}
	defer command.Process.Kill()
	scanner := bufio.NewScanner(output)
	if !scanner.Scan() || scanner.Text() != "FILE_PROCESS_READY" {
		t.Fatal("child handshake failed")
	}
	pid := uint32(command.Process.Pid)
	handle, bin, created, err := fileProcessDetails(pid)
	if err != nil {
		t.Fatal(err)
	}
	windows.CloseHandle(handle)
	if _, _, err = guardFileProcess(pid, created+1, bin, os.Getpid()); err == nil {
		t.Fatal("changed process creation accepted")
	}
	if _, _, err = guardFileProcess(pid, created, bin, 1); err == nil {
		t.Fatal("foreign terminal root accepted")
	}
	alive, closeHandle, err := guardFileProcess(pid, created, bin, os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	defer closeHandle()
	if !alive() {
		t.Fatal("owned native fixture not alive")
	}
	input.Close()
	if err = command.Wait(); err != nil {
		t.Fatal(err)
	}
	if alive() {
		t.Fatal("exited native process accepted because parent is still alive")
	}
}
