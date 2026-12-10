package winwatch

import (
	"encoding/binary"
	"strings"
	"testing"
	"unicode/utf16"
)

func fixtureChanges(names ...string) []byte {
	var out []byte
	for i, name := range names {
		chars := utf16.Encode([]rune(name))
		size := 12 + 2*len(chars)
		record := make([]byte, (size+3)&^3)
		if i < len(names)-1 {
			binary.LittleEndian.PutUint32(record, uint32(len(record)))
		}
		binary.LittleEndian.PutUint32(record[4:], 4)
		binary.LittleEndian.PutUint32(record[8:], uint32(2*len(chars)))
		for j, ch := range chars {
			binary.LittleEndian.PutUint16(record[12+j*2:], ch)
		}
		out = append(out, record...)
	}
	return out
}

func TestReviewChangeRecordsFilterTemporaryFilesAndReconcileUncertainEvents(t *testing.T) {
	odd := fixtureChanges("reviews.json")
	binary.LittleEndian.PutUint32(odd[8:], 1)
	badOffset := fixtureChanges("prefs.json", "reviews.json")
	binary.LittleEndian.PutUint32(badOffset, 0xffffffff)
	for _, tc := range []struct {
		name string
		data []byte
		want bool
	}{
		{"unrelated", fixtureChanges(".state-123", "preferences.json", ".reviews.lock"), false},
		{"rename", fixtureChanges(".state-123", "REVIEWS.JSON"), true},
		{"short name", fixtureChanges("REVIEW~1.JSO"), true},
		{"overflow", nil, true},
		{"truncated", []byte{1, 2, 3}, true},
		{"odd UTF-16 length", odd, true},
		{"invalid offset", badOffset, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := changeInBuffer(tc.data, func(filename string) bool { return strings.EqualFold(filename, "reviews.json") }); got != tc.want {
				t.Fatal(got)
			}
		})
	}
}

func TestChangeRecordsMatchRecursiveRelativeNamesAndConservativelyHandleOverflow(t *testing.T) {
	var seen []string
	match := func(name string) bool {
		seen = append(seen, name)
		return strings.HasSuffix(strings.ToLower(name), ".jsonl")
	}
	if !changeInBuffer(fixtureChanges(`project\notes.txt`, `project\nested\CHAT.JSONL`), match) {
		t.Fatal("recursive JSONL change missed")
	}
	if len(seen) != 2 || seen[1] != `project\nested\CHAT.JSONL` {
		t.Fatal("match lost relative descendant path", seen)
	}
	seen = nil
	if !changeInBuffer(nil, match) || len(seen) != 0 {
		t.Fatal("overflow required a matching filename", seen)
	}
	if !changeInBuffer(fixtureChanges(`project\SESSION~1.LOG`), func(string) bool { return false }) {
		t.Fatal("short-name update was filtered out")
	}
	if changeInBuffer(fixtureChanges("unrelated.txt"), func(string) bool { return false }) {
		t.Fatal("unrelated record was published")
	}
	if !changeInBuffer(fixtureChanges("any.txt"), nil) {
		t.Fatal("nil match did not watch all files")
	}
}
