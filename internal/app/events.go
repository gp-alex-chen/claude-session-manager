package app

import (
	"context"
	"slices"
	"sort"
	"sync"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type usageChange struct {
	Provider     provider.ID `json:"provider"`
	RuntimeToken string      `json:"runtimeToken,omitempty"`
	SessionID    string      `json:"sessionId,omitempty"`
}

type quotaChange struct {
	Provider provider.ID `json:"provider"`
	Revision uint64      `json:"revision"`
}

type deliveryChange struct {
	Kind     string `json:"kind"`
	TargetID string `json:"targetId,omitempty"`
	ReviewID string `json:"reviewId,omitempty"`
	ReportID string `json:"reportId,omitempty"`
}

type eventBatch struct {
	status   bool
	history  []string
	usage    []usageChange
	quota    []quotaChange
	delivery []deliveryChange
}

// Each lifecycle owns a distinct dispatcher. A single wake is sufficient:
// all domain dirty sets are captured atomically and drained independently.
type eventDispatcher struct {
	mu        sync.Mutex
	wake      chan struct{}
	status    bool
	history   map[provider.ID]struct{}
	usage     map[usageChange]struct{}
	quota     map[provider.ID]uint64
	quotaSeen map[provider.ID]uint64
	delivery  map[deliveryChange]struct{}
}

func newEventDispatcher() *eventDispatcher {
	return &eventDispatcher{
		wake: make(chan struct{}, 1), history: make(map[provider.ID]struct{}),
		usage: make(map[usageChange]struct{}), quota: make(map[provider.ID]uint64),
		quotaSeen: make(map[provider.ID]uint64), delivery: make(map[deliveryChange]struct{}),
	}
}

func (d *eventDispatcher) signal() {
	select {
	case d.wake <- struct{}{}:
	default:
	}
}

func (d *eventDispatcher) enqueue(e provider.Event) {
	d.mu.Lock()
	switch e.Kind {
	case provider.EventStatusChanged:
		d.status = true
	case provider.EventHistoryChanged:
		if e.Provider != "" {
			d.history[e.Provider] = struct{}{}
		}
	case provider.EventUsageChanged:
		if e.Provider != "" {
			key, _ := provider.EncodeKey(provider.SessionRef{Provider: e.Provider, ID: e.SessionID})
			d.usage[usageChange{Provider: e.Provider, RuntimeToken: e.RuntimeToken, SessionID: key}] = struct{}{}
		}
	case provider.EventQuotaChanged:
		if e.Provider == "" || e.Revision <= d.quotaSeen[e.Provider] {
			d.mu.Unlock()
			return
		}
		d.quotaSeen[e.Provider] = e.Revision
		d.quota[e.Provider] = e.Revision
	case provider.EventDeliveryChanged:
		switch {
		case e.DeliveryKind == "review_report" && e.ReviewID != "" && e.ReportID != "":
			d.delivery[deliveryChange{Kind: e.DeliveryKind, ReviewID: e.ReviewID, ReportID: e.ReportID}] = struct{}{}
		case e.DeliveryKind == "review_feedback" && e.ReviewID != "":
			d.delivery[deliveryChange{Kind: e.DeliveryKind, ReviewID: e.ReviewID}] = struct{}{}
		case e.DeliveryKind == "file_instruction" && e.SessionID != "":
			d.delivery[deliveryChange{Kind: e.DeliveryKind, TargetID: e.SessionID, ReviewID: e.ReviewID}] = struct{}{}
		}
	default:
		d.mu.Unlock()
		return
	}
	d.mu.Unlock()
	d.signal()
}

func (d *eventDispatcher) take() eventBatch {
	d.mu.Lock()
	b := eventBatch{status: d.status}
	for id := range d.history {
		b.history = append(b.history, string(id))
	}
	for item := range d.usage {
		b.usage = append(b.usage, item)
	}
	for id, revision := range d.quota {
		b.quota = append(b.quota, quotaChange{Provider: id, Revision: revision})
	}
	for item := range d.delivery {
		b.delivery = append(b.delivery, item)
	}
	d.status = false
	clear(d.history)
	clear(d.usage)
	clear(d.quota)
	clear(d.delivery)
	d.mu.Unlock()
	sort.Strings(b.history)
	sort.Slice(b.usage, func(i, j int) bool {
		a, b := b.usage[i], b.usage[j]
		if a.Provider != b.Provider {
			return a.Provider < b.Provider
		}
		if a.RuntimeToken != b.RuntimeToken {
			return a.RuntimeToken < b.RuntimeToken
		}
		return a.SessionID < b.SessionID
	})
	sort.Slice(b.quota, func(i, j int) bool { return b.quota[i].Provider < b.quota[j].Provider })
	sort.Slice(b.delivery, func(i, j int) bool {
		a, b := b.delivery[i], b.delivery[j]
		if a.Kind != b.Kind {
			return a.Kind < b.Kind
		}
		if a.TargetID != b.TargetID {
			return a.TargetID < b.TargetID
		}
		if a.ReviewID != b.ReviewID {
			return a.ReviewID < b.ReviewID
		}
		return a.ReportID < b.ReportID
	})
	return b
}

// A failed update can reopen this same generation. Retain invalidations that
// were taken just as stopping began; completeStop supplies the next wake.
func (d *eventDispatcher) retain(b eventBatch) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.status = d.status || b.status
	for _, id := range b.history {
		d.history[provider.ID(id)] = struct{}{}
	}
	for _, item := range b.usage {
		d.usage[item] = struct{}{}
	}
	for _, item := range b.quota {
		d.quota[item.Provider] = max(d.quota[item.Provider], item.Revision)
	}
	for _, item := range b.delivery {
		d.delivery[item] = struct{}{}
	}
}

// A watcher compares compact view stamps after each successful document read.
// Neither an unchanged self-write nor an unrelated record invalidates a view.
func deliverySnapshotObserver[T comparable](changed func(string)) func(map[string][]T) {
	var previous map[string][]T
	return func(next map[string][]T) {
		for key, values := range next {
			old, known := previous[key]
			if !known || !slices.Equal(old, values) {
				changed(key)
			}
		}
		for key := range previous {
			if _, exists := next[key]; !exists {
				changed(key)
			}
		}
		previous = next
	}
}

func (a *App) currentEvents() *eventDispatcher {
	if d := a.events.Load(); d != nil {
		return d
	}
	d := newEventDispatcher()
	if a.events.CompareAndSwap(nil, d) {
		return d
	}
	return a.events.Load()
}

// Identity observation is durable review metadata, not a UI invalidation.
// Keep AG's tail callback synchronous even during close/shutdown so recording
// the first native child does not depend on a running WebView worker.
func (a *App) acceptProviderEvent(e provider.Event) {
	a.acceptEventOn(a.currentEvents(), e)
}
func (a *App) acceptEventOn(d *eventDispatcher, e provider.Event) {
	if e.Kind == provider.EventIdentityObserved {
		if e.Provider == provider.Antigravity && provider.ValidUUID(e.SessionID) {
			a.noteAntigravityReviewIdentity(e.RuntimeToken, e.SessionID)
		}
		if a.events.Load() == d {
			a.identities.signal()
		}
		return
	}
	d.enqueue(e)
	if a.events.Load() == d && (e.Kind == provider.EventHistoryChanged || e.Kind == provider.EventStatusChanged) {
		a.identities.signal()
	}
}

func (a *App) runProviderEvents(ctx context.Context, d *eventDispatcher) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-d.wake:
			a.flushProviderEvents(ctx, d)
		}
	}
}

func (a *App) flushProviderEvents(ctx context.Context, d *eventDispatcher) {
	if a.events.Load() != d || !a.lifecycle.runningContext(ctx) {
		return
	}
	b := d.take()
	var retained eventBatch
	if b.status && !a.emitAgentUpdate(ctx) {
		retained.status = true
	}
	if len(b.history) != 0 && !a.publishProviderEvent(ctx, "sessions:history-changed", b.history) {
		retained.history = b.history
	}
	if len(b.usage) != 0 && !a.publishProviderEvent(ctx, "usage:changed", b.usage) {
		retained.usage = b.usage
	}
	for _, item := range b.quota {
		if !a.publishProviderEvent(ctx, "quota:changed", item) {
			retained.quota = append(retained.quota, item)
		}
	}
	for _, item := range b.delivery {
		if !a.publishProviderEvent(ctx, "delivery:changed", item) {
			retained.delivery = append(retained.delivery, item)
		}
	}
	if a.events.Load() == d && ctx.Err() == nil {
		d.retain(retained)
	}
}

// Order emission with the lifecycle transition. Provider callbacks never take
// this lock: they only queue invalidations, or persist AG's review identity.
func (a *App) publishProviderEvent(ctx context.Context, name string, args ...interface{}) bool {
	a.lifecycle.mu.Lock()
	defer a.lifecycle.mu.Unlock()
	if a.lifecycle.ctx != ctx || a.lifecycle.stopping || ctx.Err() != nil {
		return false
	}
	if a.emitEventFn != nil {
		a.emitEventFn(ctx, name, args...)
	} else {
		runtime.EventsEmit(ctx, name, args...)
	}
	return true
}
