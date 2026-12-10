package provider

import (
	"bytes"
	"errors"
)

// BoundedBuffer deliberately does not embed bytes.Buffer: io.Copy must go
// through Write, never the buffer's unbounded ReadFrom fast path.
type BoundedBuffer struct {
	buffer      bytes.Buffer
	limit       int
	overflowMsg string
}

func NewBoundedBuffer(limit int, overflowMsg string) *BoundedBuffer {
	return &BoundedBuffer{limit: limit, overflowMsg: overflowMsg}
}

func (b *BoundedBuffer) Write(data []byte) (int, error) {
	if len(data) > b.limit-b.buffer.Len() {
		return 0, errors.New(b.overflowMsg)
	}
	return b.buffer.Write(data)
}

func (b *BoundedBuffer) Bytes() []byte  { return b.buffer.Bytes() }
func (b *BoundedBuffer) String() string { return b.buffer.String() }
