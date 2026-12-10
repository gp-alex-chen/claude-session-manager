package provider

import (
	"context"
)

// StartupHistory is an in-process proof, never serialized to the frontend.
// Only a provider can construct its pinned, complete history snapshot.
type StartupHistory interface {
	PrepareLaunch(context.Context, OpenRequest) (LaunchSpec, error)
}
type StartupHistoryProvider interface {
	ReadStartupHistory(context.Context) ([]Session, StartupHistory, error)
}
