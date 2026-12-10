package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/notify"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	claudeprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/claude"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

type notificationStatusFixture struct {
	claudeprovider.Adapter
	descriptor provider.Descriptor
	list       []agent.AgentInfo
	err        error
}

func (p *notificationStatusFixture) Descriptor() provider.Descriptor { return p.descriptor }

func (p *notificationStatusFixture) Snapshot(context.Context) ([]agent.AgentInfo, error) {
	return p.list, p.err
}

func notificationBridgeFixture(t *testing.T, descriptors ...provider.Descriptor) (*App, context.Context, []*notificationStatusFixture) {
	t.Helper()
	a, _, _, dir := testApp(t)
	a.providers = provider.NewRegistry()
	var sources []*notificationStatusFixture
	for _, descriptor := range descriptors {
		p := &notificationStatusFixture{descriptor: descriptor}
		if err := a.providers.Register(p); err != nil {
			t.Fatal(err)
		}
		sources = append(sources, p)
	}
	ctx, cancel := context.WithCancel(context.Background())
	a.lifecycle.ctx = ctx
	a.lifecycle.cancel = cancel
	a.emitEventFn = func(context.Context, string, ...interface{}) {}
	cfg := state.DefaultNotificationConfig()
	cfg.Enabled = true
	// A file that does not exist ensures the test never starts an installed program.
	cfg.Program = filepath.Join(dir, "missing-notification.exe")
	cfg.Events = []string{"task_completed", "permission_requested", "input_requested"}
	a.notificationProgram = notify.NewProgramService(ctx, cfg)
	t.Cleanup(func() {
		cancel()
		a.notificationProgram.Close()
	})
	return a, ctx, sources
}

func assertNotificationAccepted(t *testing.T, a *App, want bool) {
	t.Helper()
	status := a.GetNotificationStatus()
	accepted := status.Pending != 0 || status.Running || status.Last != nil
	if accepted != want {
		t.Fatalf("notification accepted=%v, want %v: %#v", accepted, want, status)
	}
}

func TestNotificationProjectionRoutesCustomProviderWithExplicitCompletionMode(t *testing.T) {
	const id = "01900000-0000-7000-8000-000000000001"
	for _, tc := range []struct {
		name string
		mode string
	}{
		{"native completion", provider.CompletionNativeTurn},
		{"state diff completion", provider.CompletionStateDiff},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, ctx, sources := notificationBridgeFixture(t, provider.Descriptor{ID: "custom", HasCompletionSignal: true, CompletionMode: tc.mode})
			p := sources[0]
			p.list = []agent.AgentInfo{{SessionID: id, RuntimeToken: "runtime", State: "working", Status: "busy", TurnID: "t", TurnStatus: "inProgress"}}
			_ = a.GetAgents()
			a.emitAgentUpdate(ctx)
			assertNotificationAccepted(t, a, false)
			if tc.mode == provider.CompletionNativeTurn {
				p.list[0].State, p.list[0].Status, p.list[0].TurnStatus = "idle", "idle", ""
				a.emitAgentUpdate(ctx)
				assertNotificationAccepted(t, a, false) // Idle alone never proves a native turn completed.
			}
			p.err = errors.New("synthetic snapshot failure")
			a.emitAgentUpdate(ctx)
			assertNotificationAccepted(t, a, false)
			p.err = nil
			p.list[0].State, p.list[0].Status, p.list[0].TurnStatus = "idle", "idle", "completed"
			a.emitAgentUpdate(ctx) // The failed read must not erase the last successful observation.
			assertNotificationAccepted(t, a, true)
		})
	}
}

func TestNotificationProjectionUsesCapabilityAndSuccessfulEmptyBaseline(t *testing.T) {
	const id = "01900000-0000-7000-8000-000000000001"
	for _, tc := range []struct {
		descriptor provider.Descriptor
		want       bool
	}{
		{provider.Descriptor{ID: "custom", HasCompletionSignal: true, CompletionMode: provider.CompletionStateDiff}, true},
		{provider.Descriptor{ID: provider.Codex, CompletionMode: provider.CompletionNativeTurn}, false},
		{provider.Descriptor{ID: provider.Antigravity, CompletionMode: provider.CompletionNone}, false},
		{provider.Descriptor{ID: "unknown-mode", HasCompletionSignal: true, CompletionMode: "unsupported"}, false},
	} {
		t.Run(string(tc.descriptor.ID), func(t *testing.T) {
			a, ctx, sources := notificationBridgeFixture(t, tc.descriptor)
			a.emitAgentUpdate(ctx) // A successful empty snapshot is still the source's baseline.
			sources[0].list = []agent.AgentInfo{{SessionID: id, State: "blocked", Status: "waiting", WaitingFor: "approval"}}
			a.emitAgentUpdate(ctx)
			assertNotificationAccepted(t, a, tc.want)
		})
	}
}

func TestNotificationProjectionLeavesClaudeToOrderedObserver(t *testing.T) {
	const id = "01900000-0000-7000-8000-000000000001"
	a, ctx, sources := notificationBridgeFixture(t, provider.Descriptor{ID: provider.Claude, HasCompletionSignal: true, CompletionMode: provider.CompletionStateDiff})
	a.emitAgentUpdate(ctx)
	wait := agent.AgentInfo{SessionID: id, State: "blocked", Status: "waiting", WaitingFor: "approval"}
	a.bridgeNotificationStatus(ctx, provider.Claude, []agent.AgentInfo{wait})
	assertNotificationAccepted(t, a, false) // The observer, not the projected empty snapshot, owns the first baseline.
	sources[0].list = nil
	a.emitAgentUpdate(ctx)
	a.bridgeNotificationStatus(ctx, provider.Claude, []agent.AgentInfo{wait})
	assertNotificationAccepted(t, a, false) // A projected empty snapshot must not rearm the same wait.
	wait.WaitingFor = "userInput"
	a.bridgeNotificationStatus(ctx, provider.Claude, []agent.AgentInfo{wait})
	assertNotificationAccepted(t, a, true)
}

func TestNotificationShutdownPersistStartupRestoreAndGetterDoesNotDeliver(t *testing.T) {
	a, _, logs, dir := testApp(t)
	cfg := state.DefaultNotificationConfig()
	cfg.Enabled = true
	cfg.Events = append(cfg.Events, "attention_changed")
	cfg.Program = filepath.Join(dir, "missing-program.exe")
	cfg.Args = []string{"中文 参数"}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a.lifecycle.ctx = ctx
	a.lifecycle.cancel = cancel
	a.notificationProgram = notify.NewProgramService(ctx, state.DefaultNotificationConfig())
	if err := a.SetNotificationConfig(cfg); err != nil {
		t.Fatal(err)
	}
	claude, _ := a.providers.Lookup(provider.Claude)
	claude.(*claudeprovider.Adapter).GetStatus = func(context.Context) []agent.AgentInfo {
		return []agent.AgentInfo{{SessionID: "01900000-0000-7000-8000-000000000001", State: "blocked", Status: "waiting", WaitingFor: "approval"}}
	}
	_ = a.GetAgents()
	_ = a.GetAgents()
	if status := a.GetNotificationStatus(); status.Pending != 0 || status.Running || status.Last != nil {
		t.Fatalf("getter delivered: %#v", status)
	}
	a.bridgeNotificationStatus(ctx, provider.Claude, []agent.AgentInfo{})
	a.bridgeNotificationStatus(ctx, provider.Claude, []agent.AgentInfo{{SessionID: "s", State: "blocked", WaitingFor: "approval"}})
	status := a.GetNotificationStatus()
	if status.Pending == 0 && !status.Running && status.Last == nil {
		t.Fatal("observed approval was not accepted")
	}
	a.Shutdown(context.Background())
	if err := a.TestNotification("permission_requested"); err == nil {
		t.Fatal("shutdown accepted work")
	}
	if len(*logs) != 0 {
		t.Fatalf("notifications wrote logs: %v", *logs)
	}
	restarted := NewAppWithStore(state.NewStore(dir))
	restarted.providers = restarted.newProviderRegistry(false)
	stoppedCtx, stop := context.WithCancel(context.Background())
	stop()
	restarted.Startup(stoppedCtx)
	defer restarted.Shutdown(context.Background())
	got, err := restarted.GetNotificationConfig()
	if err != nil || !reflect.DeepEqual(got, cfg) {
		t.Fatalf("restore: %#v %v", got, err)
	}
	if status := restarted.GetNotificationStatus(); status.Last != nil || status.Pending != 0 {
		t.Fatal("replayed results on restart")
	}
}

func TestNotificationInvalidSaveAndCorruptionCannotEnableExecution(t *testing.T) {
	a, _, _, dir := testApp(t)
	cfg := state.DefaultNotificationConfig()
	if err := a.SetNotificationConfig(cfg); err != nil {
		t.Fatal(err)
	}
	invalid := cfg
	invalid.Enabled = true
	if err := a.SetNotificationConfig(invalid); err == nil {
		t.Fatal("enabled without program")
	}
	if got, _ := a.GetNotificationConfig(); got.Enabled {
		t.Fatal("failed save enabled notifications")
	}
	if err := os.WriteFile(filepath.Join(dir, "notification.json"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := a.GetNotificationConfig(); err == nil {
		t.Fatal("corrupt config hidden")
	}
	if err := a.SetNotificationConfig(cfg); err == nil {
		t.Fatal("overwrote corrupt file")
	}
}

func TestNotificationSnapshotDeliversAttentionWithoutNativeBadge(t *testing.T) {
	a, _, logs, dir := testApp(t)
	cfg := state.DefaultNotificationConfig()
	cfg.Enabled, cfg.Program, cfg.Events = true, filepath.Join(dir, "missing.exe"), []string{"attention_changed"}
	a.notificationProgram = notify.NewProgramService(context.Background(), cfg)
	defer a.notificationProgram.Close()
	a.SetNotificationAttention(2, true, false)
	status := a.GetNotificationStatus()
	if status.Pending == 0 && !status.Running && (status.Last == nil || status.Last.Event != "attention_changed") {
		t.Fatalf("snapshot not delivered: %#v", status)
	}
	if len(*logs) != 0 {
		t.Fatalf("unexpected application logs: %v", *logs)
	}
}
