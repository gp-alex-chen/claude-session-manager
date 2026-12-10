package winwatch

import (
	"encoding/binary"
	"strings"
	"unicode/utf16"
)

// Windows reports a name and action for every change. Ignore temporary
// atomic-write files and unrelated documents. Invalid/truncated records or
// an overflow (zero completed bytes) require a conservative reconciliation.
func changeInBuffer(data []byte, match func(string) bool) bool {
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
		if strings.Contains(filename, "~") || match == nil || match(filename) {
			return true
		}
		if next == 0 {
			return false
		}
		data = data[int(next):]
	}
}
