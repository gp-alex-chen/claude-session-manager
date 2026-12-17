package app

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/notify"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type lifecycleCoordinator struct {
	mu              sync.Mutex
	ctx             context.Context
	cancel          context.CancelFunc
	id              uint64
	stopping        bool
	stoppingDone    chan struct{}
	watcher         *agent.Watcher
	completionBadge *notify.TaskbarBadge
	windowIcon      *notify.WindowIcon
}

type restoreCoordinator struct {
	// mu protects leases and their consumed/preparation state.
	mu      sync.Mutex
	batches map[string]*sessionRestoreBatch

	// The original startup intent is generation-bound and remains protected
	// by lifecycleCoordinator.mu, not the batch lock above.
	savedIDs        []string
	savedReady      bool
	savedGeneration uint64
	savedError      error
	closedIDs       map[string]bool
	startedIDs      map[string]bool
}

type launchCoordinator struct {
	mu         sync.Mutex
	agentMu    sync.Mutex
	pending    map[string]*pendingAgentLaunch
	startPTYFn func(string, string, string) error
}

type pendingAdoption struct {
	id        string
	count     int
	cancelled atomic.Bool
}

type adoptionTracker struct {
	mu        sync.Mutex
	pending   map[string]*pendingAdoption
	cancelled map[string]struct{}
}

type reviewCoordinator struct {
	deleteMu          sync.Mutex
	closeTasks        sync.Map
	manualReports     sync.Map
	workflowMu        sync.Mutex
	feedbackWake      chan struct{}
	agReceiptTimeout  time.Duration
	agReceiptInterval time.Duration
}

func (c *reviewCoordinator) noteManualReport(id string) {
	if id != "" {
		c.manualReports.Store(id, struct{}{})
	}
}

func (c *reviewCoordinator) isManualReport(id string) bool {
	if id == "" {
		return false
	}
	_, ok := c.manualReports.Load(id)
	return ok
}

type fileTaskCoordinator struct {
	mu           sync.Mutex
	targets      map[string]*fileTaskTarget
	chooseFileFn func(context.Context, runtime.OpenDialogOptions) (string, error)
}

func (c *fileTaskCoordinator) choose(ctx context.Context, options runtime.OpenDialogOptions) (string, error) {
	choose := c.chooseFileFn
	if choose == nil {
		choose = runtime.OpenFileDialog
	}
	return choose(ctx, options)
}

func (c *fileTaskCoordinator) put(id string, target *fileTaskTarget) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.targets == nil {
		c.targets = map[string]*fileTaskTarget{}
	}
	c.targets[id] = target
}

func (c *fileTaskCoordinator) get(id string) *fileTaskTarget {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.targets[id]
}

func (c *fileTaskCoordinator) forget(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.targets, id)
}
