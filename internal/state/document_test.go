package state

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestDocumentLockReleaseErrorPreservesOperationError(t *testing.T) {
	releaseErr, mutationErr := errors.New("unlock failure"), errors.New("mutation failure")
	for _, tc := range []struct {
		name string
		op   error
		want error
	}{{"successful mutation", nil, releaseErr}, {"failed mutation", mutationErr, mutationErr}} {
		t.Run(tc.name, func(t *testing.T) {
			released := false
			err := withAcquiredDocumentLock(func() error {
				released = true
				return releaseErr
			}, func() error {
				if released {
					t.Fatal("lock released before mutation")
				}
				return tc.op
			})
			if !released || !errors.Is(err, tc.want) {
				t.Fatal(released, err)
			}
		})
	}
}

func TestDocumentMutationSkipsUnchangedAndCorruptWrites(t *testing.T) {
	s := NewStore(t.TempDir())
	path := filepath.Join(s.dir, "fixture.json")
	load := func() (map[string]int, error) {
		doc := map[string]int{}
		_, err := loadJSON(path, &doc)
		return doc, err
	}
	unchanged := func(doc *map[string]int) (bool, error) {
		(*doc)["fixture"] = 1
		return false, nil
	}
	if err := mutateJSONDocument(s, ".fixture.lock", "fixture.json", load, unchanged); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unchanged mutation wrote a document:", err)
	}
	expected := errors.New("mutation rejected")
	if err := updateJSONDocument(s, ".fixture.lock", "fixture.json", load, func(*map[string]int) error { return expected }); !errors.Is(err, expected) {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("rejected mutation wrote a document:", err)
	}
	if err := updateJSONDocument(s, ".fixture.lock", "fixture.json", load, func(doc *map[string]int) error {
		(*doc)["fixture"] = 1
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if got, err := load(); err != nil || got["fixture"] != 1 {
		t.Fatal(got, err)
	}
	if err := os.WriteFile(path, []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := updateJSONDocument(s, ".fixture.lock", "fixture.json", load, func(*map[string]int) error {
		t.Fatal("mutation invoked after corrupt load")
		return nil
	}); err == nil {
		t.Fatal("corruption ignored")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "{" {
		t.Fatal("corrupt document was overwritten:", string(data), err)
	}
}
