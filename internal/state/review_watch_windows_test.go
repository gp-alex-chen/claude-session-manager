//go:build windows

package state

import (
	"context"
	"encoding/binary"
	"testing"
	"time"
	"unicode/utf16"

	"golang.org/x/sys/windows"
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
		binary.LittleEndian.PutUint32(record[4:], windows.FILE_ACTION_RENAMED_NEW_NAME)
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
			if got := reviewChangeInBuffer(tc.data); got != tc.want {
				t.Fatal(got)
			}
		})
	}
}

func TestReviewChangesObserveOtherStoreAndStopWithoutActivity(t *testing.T) {
	root := t.TempDir()
	for i := 0; i < 2; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		changes, err := NewStore(root).WatchReviewChanges(ctx)
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		if i == 0 {
			if err := NewStore(root).PutReviewRule(ReviewRule{ID: "fixture", Name: "fixture", Text: "check"}); err != nil {
				cancel()
				t.Fatal(err)
			}
			select {
			case _, ok := <-changes:
				if !ok {
					t.Fatal("watcher stopped before a state replacement")
				}
			case <-time.After(5 * time.Second):
				cancel()
				t.Fatal("no notification from the other store")
			}
		}
		cancel()
		deadline := time.After(5 * time.Second)
		for changes != nil {
			select {
			case _, ok := <-changes:
				if !ok {
					changes = nil
				}
			case <-deadline:
				t.Fatal("watcher did not stop on context cancellation")
			}
		}
	}
}
