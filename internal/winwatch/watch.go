// Package winwatch owns cancellable directory change notifications.
package winwatch

// Options controls directory registration. Match receives a name relative to
// the watched root, including descendant paths when Recursive is enabled.
type Options struct{ Recursive bool }
