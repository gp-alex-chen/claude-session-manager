package reviewtool

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"runtime"
	"strings"
	"time"
	"unicode/utf16"
	"unsafe"

	"github.com/google/uuid"
	"golang.org/x/sys/windows"
)

const pipePrefix = `\\.\pipe\TheOne-review-`

// One local endpoint per live reviewer. The random name selects an instance,
// the server separately checks the OS-reported caller against the native CLI.
func Listen(ctx context.Context, handle func(context.Context, uint32, Request) Result) (string, <-chan struct{}, error) {
	id := uuid.NewString()
	name, _ := windows.UTF16PtrFromString(pipePrefix + id)
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", nil, err
	}
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;GA;;;" + user.User.Sid.String() + ")")
	if err != nil {
		return "", nil, err
	}
	sa := windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(sa))
	pipe, err := windows.CreateNamedPipe(name, windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_OVERLAPPED|windows.FILE_FLAG_FIRST_PIPE_INSTANCE,
		windows.PIPE_TYPE_MESSAGE|windows.PIPE_READMODE_MESSAGE|windows.PIPE_REJECT_REMOTE_CLIENTS, 1, 16<<10, MaxRequest, 0, &sa)
	if err != nil {
		return "", nil, err
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer windows.CloseHandle(pipe)
		for ctx.Err() == nil {
			if _, err := pipeIO(ctx, pipe, nil, nil); err != nil {
				return
			}
			serve(ctx, pipe, handle)
			windows.DisconnectNamedPipe(pipe)
		}
	}()
	return id, done, nil
}

func serve(parent context.Context, pipe windows.Handle, handle func(context.Context, uint32, Request) Result) {
	ctx, cancel := context.WithTimeout(parent, 20*time.Second)
	defer cancel()
	var pid uint32
	if windows.GetNamedPipeClientProcessId(pipe, &pid) != nil || pid == 0 {
		return
	}
	data := make([]byte, MaxRequest)
	n, err := pipeIO(ctx, pipe, windows.ReadFile, data)
	if err != nil {
		return
	}
	req, err := Parse(data[:n])
	var result Result
	if err != nil {
		result = Result{Status: "rejected", Message: err.Error()}
	} else {
		result = handle(ctx, pid, req)
	}
	reply, err := json.Marshal(result)
	if err != nil {
		return
	}
	if _, err = pipeIO(ctx, pipe, windows.WriteFile, reply); err == nil {
		// Don't disconnect and discard an unread reply. Wait for the client's close.
		pipeIO(ctx, pipe, windows.ReadFile, data[:1])
	}
}

type operation func(windows.Handle, []byte, *uint32, *windows.Overlapped) error

// The kernel owns both pointers until completion, including after CancelIoEx.
func pipeIO(ctx context.Context, pipe windows.Handle, op operation, data []byte) (uint32, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(event)
	ov := &windows.Overlapped{HEvent: event}
	var pins runtime.Pinner
	pins.Pin(ov)
	defer pins.Unpin()
	var n uint32
	if op == nil {
		err = windows.ConnectNamedPipe(pipe, ov)
		if errors.Is(err, windows.ERROR_PIPE_CONNECTED) {
			return 0, nil
		}
	} else {
		pins.Pin(&data[0])
		err = op(pipe, data, &n, ov)
	}
	if !errors.Is(err, windows.ERROR_IO_PENDING) {
		return n, err
	}
	done := make(chan struct{})
	stop := context.AfterFunc(ctx, func() { windows.CancelIoEx(pipe, ov); close(done) })
	err = windows.GetOverlappedResult(pipe, ov, &n, true)
	if !stop() {
		<-done
	}
	return n, err
}

func call(ctx context.Context, id string, req Request) Result {
	rejected := Result{Status: "rejected", Message: "未连接到当前审核会话，请在 TheOne 中打开该审核或使用手动反馈"}
	if uuid.Validate(id) != nil || len(id) != 36 {
		return rejected
	}
	name, _ := windows.UTF16PtrFromString(pipePrefix + id)
	pipe, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IDENTIFICATION, 0)
	if err != nil {
		return rejected
	}
	defer windows.CloseHandle(pipe)
	mode := uint32(windows.PIPE_READMODE_MESSAGE)
	if err = windows.SetNamedPipeHandleState(pipe, &mode, nil, nil); err != nil {
		return rejected
	}
	body, _ := json.Marshal(req)
	if len(body) > MaxRequest {
		return Result{Status: "rejected", Message: "请求过长"}
	}
	unknown := Result{Status: "unknown", Message: "无法确认投递结果，请检查原会话，禁止自动重发"}
	if _, err = pipeIO(ctx, pipe, windows.WriteFile, body); err != nil {
		return unknown
	}
	reply := make([]byte, MaxRequest)
	n, err := pipeIO(ctx, pipe, windows.ReadFile, reply)
	var result Result
	if err != nil || json.Unmarshal(reply[:n], &result) != nil || result.Status == "" {
		return unknown
	}
	return result
}

// RunCLI handles only the review subcommand and never starts a second GUI.
func RunCLI(args []string) int {
	var req Request
	var err error
	switch {
	case len(args) == 1 && args[0] == "feedback":
	case len(args) == 2 && args[0] == "feedback" && args[1] == "--json":
		var data []byte
		data, err = io.ReadAll(io.LimitReader(os.Stdin, MaxRequest+1))
		if err == nil && len(data) > MaxRequest {
			err = errors.New("请求过长")
		}
		if err == nil {
			req, err = Parse(data)
		}
	default:
		err = errors.New("用法: TheOne.exe review feedback [--json]")
	}
	var result Result
	if err != nil {
		result = Result{Status: "rejected", Message: err.Error()}
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), 23*time.Second)
		defer cancel()
		result = call(ctx, os.Getenv("THEONE_REVIEW_PIPE"), req)
	}
	// A PowerShell host without a console may decode a native program's
	// stdout with the OEM code page. JSON escapes survive that conversion.
	raw, _ := json.Marshal(result)
	var out strings.Builder
	for _, c := range string(raw) {
		if c < 128 {
			out.WriteByte(byte(c))
			continue
		}
		for _, unit := range utf16.Encode([]rune{c}) {
			fmt.Fprintf(&out, "\\u%04x", unit)
		}
	}
	if _, err = fmt.Fprintln(os.Stdout, out.String()); err != nil {
		return 1
	}
	if result.Status == "accepted" || result.Status == "already_sent" {
		return 0
	}
	return 1
}
