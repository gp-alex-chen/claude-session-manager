//go:build windows

package state

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"runtime"
	"strings"
	"unicode/utf16"

	"golang.org/x/sys/windows"
)

// Windows reports a name and action for every change. Ignore temporary
// atomic-write files and unrelated documents. Invalid/truncated records or
// an overflow (zero completed bytes) require a conservative reconciliation.
func reviewChangeInBuffer(data []byte) bool {
	for {
		if len(data) < 12 {
			return true
		}
		next := binary.LittleEndian.Uint32(data[0:4])
		size := binary.LittleEndian.Uint32(data[8:12])
		if size == 0 || size%2 != 0 || uint64(size) > uint64(len(data)-12) {
			return true
		}
		end := 12 + int(size)
		if next != 0 && (next%4 != 0 || uint64(next) < uint64(end) || uint64(next) >= uint64(len(data))) {
			return true
		}
		name := make([]uint16, int(size)/2)
		for i := range name {
			name[i] = binary.LittleEndian.Uint16(data[12+i*2:])
		}
		filename := string(utf16.Decode(name))
		// The store writes the long name; an external short-name update
		// should also trigger a conservative read rather than be missed.
		if strings.EqualFold(filename, "reviews.json") || strings.Contains(filename, "~") {
			return true
		}
		if next == 0 {
			return false
		}
		data = data[int(next):]
	}
}

// The owner serializes submission, completion, and cancellation. The kernel
// may access the buffer and OVERLAPPED until the request has been reaped.
type reviewDirectoryWatch struct {
	dir, event windows.Handle
	overlapped windows.Overlapped
	buffer     [32 << 10]byte
	pinner     runtime.Pinner
	pending    bool
}

func (w *reviewDirectoryWatch) arm() error {
	if err := windows.ResetEvent(w.event); err != nil {
		return err
	}
	w.overlapped = windows.Overlapped{HEvent: w.event}
	err := windows.ReadDirectoryChanges(w.dir, &w.buffer[0], uint32(len(w.buffer)), false,
		windows.FILE_NOTIFY_CHANGE_FILE_NAME|windows.FILE_NOTIFY_CHANGE_LAST_WRITE|windows.FILE_NOTIFY_CHANGE_SIZE,
		nil, &w.overlapped, 0)
	if err != nil && !errors.Is(err, windows.ERROR_IO_PENDING) {
		return err
	}
	w.pending = true
	return nil
}

func (w *reviewDirectoryWatch) result() (bool, error) {
	var count uint32
	err := windows.GetOverlappedResult(w.dir, &w.overlapped, &count, false)
	if errors.Is(err, windows.ERROR_IO_INCOMPLETE) {
		return false, err // still pending; Close must reap it
	}
	w.pending = false
	if errors.Is(err, windows.ERROR_NOTIFY_ENUM_DIR) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	if count > uint32(len(w.buffer)) {
		return true, nil
	}
	return reviewChangeInBuffer(w.buffer[:count]), nil
}

func (w *reviewDirectoryWatch) close() {
	if w.pending {
		// CancelIoEx merely requests cancellation; ERROR_NOT_FOUND may mean
		// completion raced it. Always wait for the outstanding I/O result.
		_ = windows.CancelIoEx(w.dir, &w.overlapped)
		var count uint32
		_ = windows.GetOverlappedResult(w.dir, &w.overlapped, &count, true)
		w.pending = false
	}
	w.pinner.Unpin()
	_ = windows.CloseHandle(w.event)
	_ = windows.CloseHandle(w.dir)
}

// Register the first overlapped request synchronously before the worker's
// initial snapshot. Notifications are hints, not data or dispatch authority.
func (s *Store) WatchReviewChanges(ctx context.Context) (<-chan struct{}, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return nil, err
	}
	path, err := windows.UTF16PtrFromString(s.dir)
	if err != nil {
		return nil, err
	}
	dir, err := windows.CreateFile(path, windows.FILE_LIST_DIRECTORY,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OVERLAPPED, 0)
	if err != nil {
		return nil, err
	}
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		_ = windows.CloseHandle(dir)
		return nil, err
	}
	w := &reviewDirectoryWatch{dir: dir, event: event}
	w.pinner.Pin(&w.overlapped)
	w.pinner.Pin(&w.buffer[0])
	if err := w.arm(); err != nil {
		w.close()
		return nil, err
	}
	cancelEvent, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		w.close()
		return nil, err
	}
	callbackDone := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		_ = windows.SetEvent(cancelEvent)
		close(callbackDone)
	})
	changes := make(chan struct{}, 1)
	go func() {
		defer close(changes)
		defer w.close()
		defer func() {
			if !stop() {
				<-callbackDone
			}
			_ = windows.CloseHandle(cancelEvent)
		}()
		for {
			result, err := windows.WaitForMultipleObjects([]windows.Handle{cancelEvent, w.event}, false, windows.INFINITE)
			if err != nil || result != windows.WAIT_OBJECT_0+1 || ctx.Err() != nil {
				return
			}
			changed, err := w.result()
			if err != nil {
				return
			}
			// Parse the completed buffer before reusing it, then rearm
			// before waking the reader. The directory handle retains changes
			// between these overlapped requests.
			if err := w.arm(); err != nil {
				return
			}
			if changed {
				select {
				case changes <- struct{}{}:
				default:
				}
			}
		}
	}()
	return changes, nil
}
