//go:build windows && integration

package app

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/UserExistsError/conpty"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	claudeprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/claude"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
	"golang.org/x/sys/windows"
)

const reviewConsoleFixtureSource = `package main
import("bufio";"encoding/json";"fmt";"os";"os/exec";"unsafe";"golang.org/x/sys/windows")
func main(){
 if len(os.Args)==2&&os.Args[1]=="--grandchild" {fmt.Println("GRANDCHILD_READY");windows.WaitForSingleObject(windows.CurrentProcess(),windows.INFINITE);return}
 child:=exec.Command(os.Args[0],"--grandchild");pipe,err:=child.StdoutPipe();if err!=nil {panic(err)}
 if err=child.Start();err!=nil {panic(err)};reader:=bufio.NewScanner(pipe);if !reader.Scan(){panic("grandchild handshake")}
 var ids [32]uint32;count,_,_:=windows.NewLazySystemDLL("kernel32.dll").NewProc("GetConsoleProcessList").Call(uintptr(unsafe.Pointer(&ids[0])),uintptr(len(ids)))
 if count>uintptr(len(ids)){panic("console process limit")}
 var mode uint32;inputTTY:=windows.GetConsoleMode(windows.Handle(os.Stdin.Fd()),&mode)==nil;outputTTY:=windows.GetConsoleMode(windows.Handle(os.Stdout.Fd()),&mode)==nil
 data,_:=json.Marshal(struct{Args []string;PID,Grandchild int;Members []uint32;InputTTY,OutputTTY bool;Env string}{os.Args[1:],os.Getpid(),child.Process.Pid,ids[:count],inputTTY,outputTTY,os.Getenv("THEONE_REVIEW_PROVIDER_ENV")})
 if err=os.WriteFile(os.Getenv("THEONE_REVIEW_PTY_REPORT"),data,0600);err!=nil{panic(err)}
 fmt.Println("REVIEW_READY")
 input:=bufio.NewScanner(os.Stdin);for input.Scan(){
  if input.Text()=="size" {var info windows.ConsoleScreenBufferInfo;if err:=windows.GetConsoleScreenBufferInfo(windows.Handle(os.Stdout.Fd()),&info);err!=nil{panic(err)};fmt.Printf("REVIEW_SIZE:%dx%d\n",info.Size.X,info.Size.Y)
  } else {fmt.Println("REVIEW_ECHO:"+input.Text())}
 }
}`

type reviewPTYProvider struct {
	claudeprovider.Adapter
	executable   string
	closed       atomic.Int32
	nativeID     string
	nativeDir    string
	deleted      atomic.Bool
	beforeDelete func() error
}

func (p *reviewPTYProvider) NativeDeleteCapability(context.Context) (provider.NativeDeleteCapability, error) {
	return provider.NativeDeleteCapability{Supported: true}, nil
}
func (p *reviewPTYProvider) FindNativeSessionForDelete(context.Context, string) (provider.Session, bool, error) {
	return provider.Session{Dir: p.nativeDir, Name: "Synthetic review"}, !p.deleted.Load(), nil
}
func (p *reviewPTYProvider) DeleteNativeSession(_ context.Context, id, dir string) error {
	if id != p.nativeID || dir != p.nativeDir {
		return fmt.Errorf("wrong synthetic target")
	}
	if p.beforeDelete != nil {
		if err := p.beforeDelete(); err != nil {
			return err
		}
	}
	p.deleted.Store(true)
	return nil
}

func (p *reviewPTYProvider) PrepareLaunch(context.Context, provider.OpenRequest) (provider.LaunchSpec, error) {
	// LaunchSpec.Env contains overrides, not the inherited Windows block.
	// Manager merges that block itself (including drive-directory entries).
	return provider.LaunchSpec{Command: "claude", Executable: p.executable, Env: []string{"THEONE_REVIEW_PROVIDER_ENV=preserved"}, Close: func() { p.closed.Add(1) }}, nil
}

// Only a synthetic CLI is launched. The driver gives the host the same GUI PE
// subsystem as production, which the old pipe-only launcher tests did not cover.
func TestReviewNativeConPTYFromGUIHostIntegration(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, "probe.go")
	if err := os.WriteFile(source, []byte(reviewConsoleFixtureSource), 0600); err != nil {
		t.Fatal(err)
	}
	binDir := filepath.Join(root, "native 中文 & %literal% !")
	if err := os.MkdirAll(binDir, 0700); err != nil {
		t.Fatal(err)
	}
	native := filepath.Join(binDir, "probe.exe")
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	build := exec.CommandContext(ctx, "go", "build", "-o", native, source)
	build.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	image, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	pe := int(binary.LittleEndian.Uint32(image[0x3c:0x40]))
	subsystem := pe + 4 + 20 + 68
	if subsystem+2 > len(image) || string(image[pe:pe+4]) != "PE\x00\x00" {
		t.Fatal("invalid fixture PE")
	}
	binary.LittleEndian.PutUint16(image[subsystem:subsystem+2], 2)
	gui := filepath.Join(root, "gui-review-host.exe")
	if err = os.WriteFile(gui, image, 0700); err != nil {
		t.Fatal(err)
	}
	host := exec.CommandContext(ctx, gui, "-test.run=^TestReviewConPTYGUIHostFixture$")
	host.Env = append(os.Environ(), "THEONE_REVIEW_PTY_NATIVE="+native)
	host.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	if out, err := host.CombinedOutput(); err != nil {
		t.Fatalf("GUI host review: %v\n%s", err, out)
	}
}

func TestReviewConPTYGUIHostFixture(t *testing.T) {
	native := os.Getenv("THEONE_REVIEW_PTY_NATIVE")
	if native == "" {
		return
	}
	window, _, _ := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetConsoleWindow").Call()
	if window != 0 {
		t.Fatal("fixture host unexpectedly owns a console")
	}
	for _, ending := range []string{"close", "shutdown", "delete"} {
		t.Run(ending, func(t *testing.T) { reviewConPTYScenario(t, native, ending) })
	}
	if t.Failed() {
		os.Exit(1)
	}
	os.Exit(0)
}

func reviewConPTYScenario(t *testing.T, native, ending string) {
	a, store, _, root := testApp(t)
	p := &reviewPTYProvider{executable: native}
	a.providers = provider.NewRegistry()
	if err := a.providers.Register(p); err != nil {
		t.Fatal(err)
	}
	reportFile := filepath.Join(root, "console.json")
	t.Setenv("THEONE_REVIEW_PTY_REPORT", reportFile)
	output := make(chan string, 128)
	var nativePID int
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{Data: func(_ string, data string) { raw, _ := base64.StdEncoding.DecodeString(data); output <- string(raw) }}, store.SaveOpen, func(command, dir string, cols, rows int, env []string) (terminal.Pty, error) {
		pty, err := conpty.Start(command, conpty.ConPtyWorkDir(dir), conpty.ConPtyDimensions(cols, rows), conpty.ConPtyEnv(env))
		if err == nil {
			nativePID = pty.Pid()
		}
		return pty, err
	})
	defer a.Shutdown(context.Background())
	requirement := "检查文档\n\"quoted\" \\ & echo never %PATH% $(never) `literal`"
	rec, err := a.StartReviewSession(ReviewRequest{ParentID: "12345678-abcd-ef01-2345-6789abcdef01", Dir: root, Provider: "claude", Model: "fixture-model", Effort: "high", Requirement: requirement})
	if err != nil {
		t.Fatal(err)
	}
	handles := []windows.Handle{}
	hold := func(pid int) {
		t.Helper()
		h, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_TERMINATE, false, uint32(pid))
		if err != nil {
			t.Fatal(err)
		}
		handles = append(handles, h)
	}
	hold(nativePID)
	defer func() {
		for _, h := range handles {
			_ = windows.TerminateProcess(h, 1)
			_, _ = windows.WaitForSingleObject(h, 2000)
			_ = windows.CloseHandle(h)
		}
	}()
	text := ""
	waitText := func(needle string) {
		t.Helper()
		timer := time.NewTimer(5 * time.Second)
		defer timer.Stop()
		for !strings.Contains(text, needle) {
			select {
			case part := <-output:
				text += part
			case <-timer.C:
				t.Fatalf("missing ConPTY output %q; got %q", needle, text)
			}
		}
	}
	waitText("REVIEW_READY")
	var report struct {
		Args                []string
		PID, Grandchild     int
		Members             []uint32
		InputTTY, OutputTTY bool
		Env                 string
	}
	data, err := os.ReadFile(reportFile)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(data, &report); err != nil {
		t.Fatal(err)
	}
	hold(report.Grandchild)
	if report.PID != nativePID || !slices.Contains(report.Members, uint32(nativePID)) || !slices.Contains(report.Members, uint32(report.Grandchild)) || !report.InputTTY || !report.OutputTTY || report.Env != "preserved" {
		t.Fatalf("console or provider environment detached: %+v", report)
	}
	if !strings.Contains(report.Args[len(report.Args)-1], requirement) {
		t.Fatal("native argv changed", report.Args)
	}
	a.TermWrite(rec.RuntimeToken, base64.StdEncoding.EncodeToString([]byte("交互输入\r")))
	waitText("REVIEW_ECHO:交互输入")
	a.TermResize(rec.RuntimeToken, 91, 27)
	a.TermWrite(rec.RuntimeToken, base64.StdEncoding.EncodeToString([]byte("size\r")))
	waitText("REVIEW_SIZE:91x27")
	if ending == "close" {
		a.TermKill(rec.RuntimeToken)
	} else if ending == "delete" {
		p.nativeID = rec.ChildID
		p.nativeDir = root
		p.beforeDelete = func() error {
			if p.closed.Load() != 1 {
				return fmt.Errorf("native deletion preceded cleanup")
			}
			for _, h := range handles {
				result, err := windows.WaitForSingleObject(h, 0)
				if err != nil || result != windows.WAIT_OBJECT_0 {
					return fmt.Errorf("native deletion preceded process exit: %v %v", result, err)
				}
			}
			return nil
		}
		result, err := a.DeleteNativeReview(rec.ID)
		if err != nil || result.Stage != "deleted" {
			t.Fatal(result, err)
		}
		a.Shutdown(context.Background())
	} else {
		a.Shutdown(context.Background())
	}
	for _, h := range handles {
		result, err := windows.WaitForSingleObject(h, 3000)
		if err != nil || result != windows.WAIT_OBJECT_0 {
			t.Fatal("hosted process survived "+ending, result, err)
		}
	}
	if p.closed.Load() != 1 {
		t.Fatal("provider cleanup count", p.closed.Load())
	}
	restarted := NewAppWithStore(store)
	doc, err := restarted.LoadReviewState()
	expectedRecords := 1
	if ending == "delete" {
		expectedRecords = 0
	}
	if err != nil || len(doc.Sessions) != expectedRecords || (expectedRecords == 1 && doc.Sessions[0].Requirement != requirement) || len(restarted.GetOpenSessions()) != 0 {
		t.Fatal("pending review persistence changed", doc, err)
	}
	fmt.Println("review ConPTY " + ending + ": argv, TTY, input, resize, descendants, cleanup passed")
}
