package reviewtool

import (
	"strings"
	"testing"
)

func TestReviewToolRejectsInvalidArgumentsAndRoutingOverrides(t *testing.T) {
	for _, raw := range []string{"null", "[]", "{} {}", "{\"feedback\":null}", "{\"target\":\"other\"}", "{\"path\":\"file\"}", "{\"instruction\":\"" + strings.Repeat("x", 4097) + "\"}", "{\"feedback\":\"\\u0000\"}"} {
		if _, err := Parse([]byte(raw)); err == nil {
			t.Fatal("accepted malformed or out-of-scope request", raw)
		}
	}
	for _, raw := range []string{"{}", "{\"feedback\":\"中文\",\"instruction\":\"核对\"}"} {
		if _, err := Parse([]byte(raw)); err != nil {
			t.Fatal(err)
		}
	}
}
