package provider

import (
	"io"
	"strings"
	"testing"
)

func TestBoundedBufferWritesAndRejectsOverflow(t *testing.T) {
	const message = "custom output limit"
	b := NewBoundedBuffer(4, message)
	if _, ok := any(b).(io.ReaderFrom); ok {
		t.Fatal("bounded writer must not expose ReaderFrom")
	}
	if n, err := b.Write([]byte("ab")); n != 2 || err != nil {
		t.Fatal(n, err)
	}
	if n, err := io.Copy(b, strings.NewReader("cd")); n != 2 || err != nil {
		t.Fatal(n, err)
	}
	if n, err := b.Write([]byte("e")); n != 0 || err == nil || err.Error() != message {
		t.Fatal(n, err)
	}
	if got := b.String(); got != "abcd" || string(b.Bytes()) != got {
		t.Fatal(got)
	}
	// A single oversized first write must also fail without buffering a prefix.
	const largeLimit = 1 << 20
	const largeMessage = "模型列表输出超过限制"
	large := NewBoundedBuffer(largeLimit, largeMessage)
	if n, err := large.Write(make([]byte, largeLimit+1)); n != 0 || err == nil || err.Error() != largeMessage || len(large.Bytes()) != 0 {
		t.Fatalf("oversized first write: n=%d err=%v buffered=%d", n, err, len(large.Bytes()))
	}
}

func TestBoundedBufferIOCopyCannotBypassLimit(t *testing.T) {
	for _, fixture := range []struct {
		limit   int
		message string
		payload string
	}{
		{4, "custom overflow", "oversized"},
		// Exercise multi-chunk copies as well as a small single-write overflow.
		{1 << 20, "模型列表输出超过限制", strings.Repeat("x", (1<<20)+1)},
	} {
		for _, src := range []io.Reader{
			strings.NewReader(fixture.payload),
			struct{ io.Reader }{strings.NewReader(fixture.payload)},
		} {
			b := NewBoundedBuffer(fixture.limit, fixture.message)
			n, err := io.Copy(b, src)
			if err == nil || err.Error() != fixture.message || n > int64(fixture.limit) || len(b.Bytes()) > fixture.limit {
				t.Fatalf("copy escaped limit %d: n=%d err=%v buffered=%d", fixture.limit, n, err, len(b.Bytes()))
			}
		}
	}
}
