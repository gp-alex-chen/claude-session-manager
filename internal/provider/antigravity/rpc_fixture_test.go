package antigravity

import (
	"encoding/json"
	"strings"
)

type rpcFixture struct {
	*strings.Reader
	requests []map[string]any
	closed   bool
}

func (f *rpcFixture) Write(p []byte) (int, error) {
	var m map[string]any
	if err := json.Unmarshal(p, &m); err != nil {
		return 0, err
	}
	f.requests = append(f.requests, m)
	return len(p), nil
}
func (f *rpcFixture) Close() error { f.closed = true; return nil }
