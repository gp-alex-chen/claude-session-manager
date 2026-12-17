//go:build windows

package winwatch

import (
	"context"
	"errors"
	"runtime"

	"golang.org/x/sys/windows"
)

// The owner serializes submission, completion, and cancellation. The kernel
// may access the buffer and OVERLAPPED until the request has been reaped.
type directoryWatch struct {
	dir, event windows.Handle
	overlapped windows.Overlapped
	buffer     [32 << 10]byte
	match      func(string) bool
	recursive  bool
	dirNames   bool
	pinner     runtime.Pinner
	pending    bool
}

func (w *directoryWatch) arm() error {
	if err := windows.ResetEvent(w.event); err != nil {
		return err
	}
	w.overlapped = windows.Overlapped{HEvent: w.event}
	filter := uint32(windows.FILE_NOTIFY_CHANGE_FILE_NAME | windows.FILE_NOTIFY_CHANGE_LAST_WRITE | windows.FILE_NOTIFY_CHANGE_SIZE)
	if w.dirNames {
		filter |= windows.FILE_NOTIFY_CHANGE_DIR_NAME
	}
	err := windows.ReadDirectoryChanges(w.dir, &w.buffer[0], uint32(len(w.buffer)), w.recursive,
		filter,
		nil, &w.overlapped, 0)
	if err != nil && !errors.Is(err, windows.ERROR_IO_PENDING) {
		return err
	}
	w.pending = true
	return nil
}

func (w *directoryWatch) result() (bool, error) {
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
	return changeInBuffer(w.buffer[:count], w.match), nil
}

func (w *directoryWatch) close() {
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

// WatchDir registers the first overlapped request synchronously. A consumer
// can then read its initial snapshot without an unobserved registration gap.
// Closing the returned channel means all kernel I/O and handles are reaped.
func WatchDir(ctx context.Context, directory string, match func(string) bool, options ...Options) (<-chan struct{}, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	path, err := windows.UTF16PtrFromString(directory)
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
	recursive := len(options) > 0 && options[0].Recursive
	dirNames := len(options) > 0 && options[0].DirNames
	w := &directoryWatch{dir: dir, event: event, match: match, recursive: recursive, dirNames: dirNames}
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
