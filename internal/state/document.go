package state

import (
	"encoding/json"
	"os"
	"path/filepath"
)

// withDocumentLock also supports the independent dispatch leases, whose
// callbacks acquire Store.mu later. It must not take Store.mu itself.
func (s *Store) withDocumentLock(name string, fn func() error) error {
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return err
	}
	release, err := lockDocumentFile(filepath.Join(s.dir, name))
	if err != nil {
		return err
	}
	return withAcquiredDocumentLock(release, fn)
}

func withAcquiredDocumentLock(release, fn func() error) (result error) {
	defer func() {
		if err := release(); result == nil {
			result = err
		}
	}()
	return fn()
}

// Keep the cross-process document lock around the fresh load, mutation and
// atomic replacement, under the same Store.mu used by readers. A failed
// decode must not be overwritten, and unchanged operations never write.
func mutateDocument[T any](s *Store, lockFile string, loadLocked func() (T, error), saveLocked func(T) error, fn func(*T) (bool, error)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.withDocumentLock(lockFile, func() error {
		doc, err := loadLocked()
		if err != nil {
			return err
		}
		changed, err := fn(&doc)
		if err != nil || !changed {
			return err
		}
		return saveLocked(doc)
	})
}

func mutateJSONDocument[T any](s *Store, lockFile, dataFile string, loadLocked func() (T, error), fn func(*T) (bool, error)) error {
	return mutateDocument(s, lockFile, loadLocked, func(doc T) error {
		data, err := json.Marshal(doc)
		if err != nil {
			return err
		}
		return atomicWrite(filepath.Join(s.dir, dataFile), data)
	}, fn)
}

func updateJSONDocument[T any](s *Store, lockFile, dataFile string, loadLocked func() (T, error), fn func(*T) error) error {
	return mutateJSONDocument(s, lockFile, dataFile, loadLocked, func(doc *T) (bool, error) {
		return true, fn(doc)
	})
}
