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
}

func TestBoundedBufferIOCopyCannotBypassLimit(t *testing.T) {
	const message = "custom overflow"
	for _, src := range []io.Reader{
		strings.NewReader("oversized"),
		struct{ io.Reader }{strings.NewReader("oversized")},
	} {
		b := NewBoundedBuffer(4, message)
		n, err := io.Copy(b, src)
		if err == nil || err.Error() != message || n > 4 || len(b.Bytes()) > 4 {
			t.Fatalf("copy escaped limit: n=%d err=%v buffered=%d", n, err, len(b.Bytes()))
		}
	}
}
