//go:build windows

package state

import (
	"context"
	"testing"
	"time"
)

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

func TestReviewWatchFilenameFilter(t *testing.T) {
	for _, filename := range []string{"reviews.json", "REVIEWS.JSON"} {
		if !reviewDocumentName(filename) {
			t.Fatal("review document excluded", filename)
		}
	}
	for _, filename := range []string{".state-123", "settings.json", ".reviews.lock", "nested\\reviews.json"} {
		if reviewDocumentName(filename) {
			t.Fatal("unrelated document included", filename)
		}
	}
}
