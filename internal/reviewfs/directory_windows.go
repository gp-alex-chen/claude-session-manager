//go:build windows

package reviewfs

import (
	"errors"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

type Dir struct {
	root, id string
	legacy   bool
	handles  []windows.Handle
}

func (d *Dir) Close() {
	if d == nil {
		return
	}
	for i := len(d.handles) - 1; i >= 0; i-- {
		windows.CloseHandle(d.handles[i])
	}
	d.handles = nil
}

// Open owned components relative to checked handles. Renaming a directory or
// replacing its pathname with a junction cannot redirect subsequent file I/O.
// Only the explicitly selected workspace root may resolve a directory mapping.
func Open(rootPath, id string, create bool) (*Dir, error) {
	return open(rootPath, id, create, false)
}

// The legacy state directory has the same checked-handle contract as project
// material directories. Only the application-owned layout differs.
func OpenLegacy(rootPath, id string, create bool) (*Dir, error) {
	return open(rootPath, id, create, true)
}

func open(rootPath, id string, create, legacy bool) (*Dir, error) {
	if _, err := Path(rootPath, id, "report.md"); err != nil {
		return nil, err
	}
	name, err := windows.UTF16PtrFromString(rootPath)
	if err != nil {
		return nil, err
	}
	access := uint32(windows.GENERIC_READ)
	if create {
		access |= windows.GENERIC_WRITE
	}
	root, err := windows.CreateFile(name, access, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return nil, err
	}
	dir := &Dir{root: rootPath, id: id, legacy: legacy, handles: []windows.Handle{root}}
	parts := []string{".theone", "reviews", id}
	if legacy {
		parts = []string{"review-materials", id}
	}
	for _, part := range parts {
		handle, err := openReviewRelative(dir.handles[len(dir.handles)-1], part, create, true)
		if err != nil {
			dir.Close()
			return nil, err
		}
		dir.handles = append(dir.handles, handle)
	}
	return dir, nil
}

func openReviewRelative(parent windows.Handle, name string, create, directory bool) (windows.Handle, error) {
	objectName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return 0, err
	}
	attributes := &windows.OBJECT_ATTRIBUTES{RootDirectory: parent, ObjectName: objectName, Attributes: windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE}
	attributes.Length = uint32(unsafe.Sizeof(*attributes))
	access, disposition := uint32(windows.FILE_GENERIC_READ), uint32(windows.FILE_OPEN)
	options := uint32(windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT)
	if directory {
		options |= windows.FILE_DIRECTORY_FILE
	} else {
		options |= windows.FILE_NON_DIRECTORY_FILE
	}
	if create {
		access |= windows.FILE_GENERIC_WRITE
		if directory {
			disposition = windows.FILE_OPEN_IF
		} else {
			disposition = windows.FILE_CREATE
		}
	}
	var handle windows.Handle
	var status windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(&handle, access, attributes, &status, nil, windows.FILE_ATTRIBUTE_NORMAL, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, disposition, options, 0, 0)
	if err != nil {
		if native, ok := err.(windows.NTStatus); ok {
			err = native.Errno()
		}
		return 0, &os.PathError{Op: "open", Path: name, Err: err}
	}
	var info windows.ByHandleFileInformation
	if err = windows.GetFileInformationByHandle(handle, &info); err != nil {
		windows.CloseHandle(handle)
		return 0, err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || (info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != directory {
		windows.CloseHandle(handle)
		return 0, errors.New("审核材料含链接、重定向或类型不符")
	}
	return handle, nil
}

func (d *Dir) OpenFile(name string, create bool) (*os.File, error) {
	if d == nil || len(d.handles) == 0 {
		return nil, os.ErrClosed
	}
	path, err := Path(d.root, d.id, name)
	if err != nil {
		return nil, err
	}
	if d.legacy {
		path = filepath.Join(d.root, "review-materials", d.id, name)
	}
	handle, err := openReviewRelative(d.handles[len(d.handles)-1], name, create, false)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(handle), path), nil
}

func (d *Dir) CheckLocation() error {
	if d == nil || len(d.handles) == 0 {
		return os.ErrClosed
	}
	current, err := open(d.root, d.id, false, d.legacy)
	if err != nil {
		return err
	}
	defer current.Close()
	for i, handle := range d.handles {
		var before, after windows.ByHandleFileInformation
		if err = windows.GetFileInformationByHandle(handle, &before); err != nil {
			return err
		}
		if err = windows.GetFileInformationByHandle(current.handles[i], &after); err != nil {
			return err
		}
		if before.VolumeSerialNumber != after.VolumeSerialNumber || before.FileIndexHigh != after.FileIndexHigh || before.FileIndexLow != after.FileIndexLow {
			return errors.New("审核材料目录在操作期间已变化，文件尚未投递")
		}
	}
	return nil
}
