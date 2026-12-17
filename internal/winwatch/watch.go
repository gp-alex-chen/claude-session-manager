// Package winwatch owns cancellable directory change notifications.
package winwatch

// Options controls directory registration. Match receives a name relative to
// the watched root, including descendant paths when Recursive is enabled.
// Setting DirNames also observes subdirectory creation, removal, and renames.
type Options struct {
	Recursive bool
	DirNames  bool
}
