//go:build !windows

package reviewfs

import (
	"errors"
	"os"
)

// No check-then-open fallback: the application's security contract requires
// Windows relative handle operations and file-identity verification.
var errUnsupported = errors.New("审核安全目录操作仅支持 Windows")

type Dir struct{}

func Open(string, string, bool) (*Dir, error)        { return nil, errUnsupported }
func OpenLegacy(string, string, bool) (*Dir, error)  { return nil, errUnsupported }
func OpenRefs(string, bool) (*Dir, error)            { return nil, errUnsupported }
func (*Dir) Close()                                  {}
func (*Dir) OpenFile(string, bool) (*os.File, error) { return nil, errUnsupported }
func (*Dir) OpenFileWritable(string) (*os.File, error) {
	return nil, errUnsupported
}
func (*Dir) CheckLocation() error { return errUnsupported }
