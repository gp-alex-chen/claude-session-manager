package provider

// RuntimeCloseClaimer retires an exact native identity before its Manager close
// ticket is issued. It must release all provider locks before PTY cleanup.
type RuntimeCloseClaimer interface {
	ClaimRuntimeClose(token, nativeID string) bool
}
