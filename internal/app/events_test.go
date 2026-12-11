package app

import (
	"context"
	"reflect"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

func TestEventDispatcherCoalescesEachDomainIndependently(t *testing.T) {
	d := newEventDispatcher()
	const raw = "01900000-0000-7000-8000-000000000001"
	status := provider.Event{Kind: provider.EventStatusChanged, Provider: provider.Codex}
	history := provider.Event{Kind: provider.EventHistoryChanged, Provider: provider.Claude}
	usage := provider.Event{Kind: provider.EventUsageChanged, Provider: provider.Codex, RuntimeToken: "new-codex-fixture", SessionID: raw}
	review := provider.Event{Kind: provider.EventDeliveryChanged, DeliveryKind: "review_feedback", ReviewID: "review-fixture"}
	publication := provider.Event{Kind: provider.EventDeliveryChanged, DeliveryKind: "review_report", ReviewID: "review-fixture", ReportID: "report-one"}
	secondPublication := publication
	secondPublication.ReportID = "report-two"
	file := provider.Event{Kind: provider.EventDeliveryChanged, DeliveryKind: "file_instruction", SessionID: "codex:" + raw}
	for range 3 {
		for _, e := range []provider.Event{status, history, usage, review, file, publication, secondPublication} {
			d.enqueue(e)
		}
	}
	for _, revision := range []uint64{2, 5, 3, 5} {
		d.enqueue(provider.Event{Kind: provider.EventQuotaChanged, Provider: provider.Antigravity, Revision: revision})
	}
	if len(d.wake) != 1 {
		t.Fatal("domain burst did not coalesce")
	}
	<-d.wake
	batch := d.take()
	if !batch.status || !reflect.DeepEqual(batch.history, []string{"claude"}) ||
		!reflect.DeepEqual(batch.usage, []usageChange{{Provider: provider.Codex, RuntimeToken: "new-codex-fixture", SessionID: "codex:" + raw}}) ||
		!reflect.DeepEqual(batch.quota, []quotaChange{{Provider: provider.Antigravity, Revision: 5}}) ||
		!reflect.DeepEqual(batch.delivery, []deliveryChange{
			{Kind: "file_instruction", TargetID: "codex:" + raw}, {Kind: "review_feedback", ReviewID: "review-fixture"},
			{Kind: "review_report", ReviewID: "review-fixture", ReportID: "report-one"}, {Kind: "review_report", ReviewID: "review-fixture", ReportID: "report-two"},
		}) {
		t.Fatalf("incorrect independent dirty sets: %+v", batch)
	}
	d.enqueue(provider.Event{Kind: provider.EventQuotaChanged, Provider: provider.Antigravity, Revision: 4})
	if len(d.wake) != 0 {
		t.Fatal("already delivered revision was replayed")
	}
	d.enqueue(provider.Event{Kind: provider.EventQuotaChanged, Provider: provider.Antigravity, Revision: 6})
	next := d.take()
	if next.status || len(next.history) != 0 || len(next.usage) != 0 || len(next.delivery) != 0 ||
		!reflect.DeepEqual(next.quota, []quotaChange{{Provider: provider.Antigravity, Revision: 6}}) {
		t.Fatal("quota dirtied another channel", next)
	}
}

func TestEventDispatcherPublishesQuotaWithoutStatusAndRejectsOldLifecycle(t *testing.T) {
	a, _, _, _ := testApp(t)
	oldCtx, cancelOld := context.WithCancel(context.Background())
	defer cancelOld()
	a.lifecycle.ctx = oldCtx
	a.lifecycle.watcher = agent.NewWatcher(nil)
	old := a.currentEvents()
	type emitted struct {
		name string
		args []interface{}
	}
	var events []emitted
	a.emitEventFn = func(_ context.Context, name string, args ...interface{}) {
		events = append(events, emitted{name, args})
	}
	old.enqueue(provider.Event{Kind: provider.EventQuotaChanged, Provider: provider.Antigravity, Revision: 7})
	a.flushProviderEvents(oldCtx, old)
	if len(events) != 1 || events[0].name != "quota:changed" || !reflect.DeepEqual(events[0].args, []interface{}{quotaChange{Provider: provider.Antigravity, Revision: 7}}) {
		t.Fatalf("quota was not sent independently: %#v", events)
	}
	old.enqueue(provider.Event{Kind: provider.EventStatusChanged, Provider: provider.Codex})
	a.flushProviderEvents(oldCtx, old)
	if len(events) != 2 || events[1].name != "agents:update" || len(events[1].args) != 1 {
		t.Fatalf("status must have exactly one argument: %#v", events)
	}
	old.enqueue(provider.Event{Kind: provider.EventHistoryChanged, Provider: provider.Claude})
	newCtx, cancelNew := context.WithCancel(context.Background())
	defer cancelNew()
	a.lifecycle.ctx = newCtx
	current := newEventDispatcher()
	a.events.Store(current)
	a.flushProviderEvents(oldCtx, old)
	if len(events) != 2 {
		t.Fatal("retired generation published", events)
	}
	current.enqueue(provider.Event{Kind: provider.EventQuotaChanged, Provider: provider.Antigravity, Revision: 1})
	a.flushProviderEvents(newCtx, current)
	if len(events) != 3 || events[2].name != "quota:changed" {
		t.Fatal("new generation failed to deliver", events)
	}
	a.lifecycle.stopping = true
	current.enqueue(provider.Event{Kind: provider.EventQuotaChanged, Provider: provider.Antigravity, Revision: 2})
	a.flushProviderEvents(newCtx, current)
	if len(events) != 3 {
		t.Fatal("stopping generation published", events)
	}
	a.lifecycle.stopping = false
	a.flushProviderEvents(newCtx, current)
	if len(events) != 4 || !reflect.DeepEqual(events[3].args, []interface{}{quotaChange{Provider: provider.Antigravity, Revision: 2}}) {
		t.Fatal("same-generation update failure lost pending quota", events)
	}
}
