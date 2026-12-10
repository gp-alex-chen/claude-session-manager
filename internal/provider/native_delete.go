package provider

import "context"

type NativeDeleteCapability struct {
	Supported    bool   `json:"supported"`
	Instructions string `json:"instructions"`
}
type NativeDeletionProvider interface {
	NativeDeleteCapability(context.Context) (NativeDeleteCapability, error)
	DeleteNativeSession(context.Context, string, string) error
	FindNativeSessionForDelete(context.Context, string) (Session, bool, error)
}
