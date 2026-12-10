// Package winproc owns the Windows child-process isolation primitives.
package winproc

import "fmt"

// ResumeError separates a failed suspended-process resume from job creation,
// assignment and exec errors so callers can retain their domain diagnostics.
type ResumeError struct {
	Status uintptr
}

func (e *ResumeError) Error() string {
	return fmt.Sprintf("NTSTATUS 0x%x", e.Status)
}
