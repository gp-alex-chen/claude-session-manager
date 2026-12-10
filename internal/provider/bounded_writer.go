package provider

import (
	"bytes"
	"errors"
)

// boundedBuffer deliberately does not embed bytes.Buffer: io.Copy must go
// through Write, never the buffer's unbounded ReadFrom fast path.
type boundedBuffer struct {
	buffer      bytes.Buffer
	limit       int
	overflowMsg string
}

func newBoundedBuffer(limit int, overflowMsg string) *boundedBuffer {
	return &boundedBuffer{limit: limit, overflowMsg: overflowMsg}
}

func (b *boundedBuffer) Write(data []byte) (int, error) {
	if len(data) > b.limit-b.buffer.Len() {
		return 0, errors.New(b.overflowMsg)
	}
	return b.buffer.Write(data)
}

func (b *boundedBuffer) Bytes() []byte  { return b.buffer.Bytes() }
func (b *boundedBuffer) String() string { return b.buffer.String() }
