package app

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"sync/atomic"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

type coordinatorLaunchFixture struct {
	id   provider.ID
	spec provider.LaunchSpec
}

func (p *coordinatorLaunchFixture) Descriptor() provider.Descriptor {
	return provider.Descriptor{ID: p.id, Name: "fixture"}
}
func (*coordinatorLaunchFixture) ValidateSessionID(string) error { return nil }
func (p *coordinatorLaunchFixture) PrepareLaunch(context.Context, provider.OpenRequest) (provider.LaunchSpec, error) {
	return p.spec, nil
}

func TestPreparedAgentLaunchRetainsBindingAndCleanupPolicies(t *testing.T) {
	const rawID = "01900000-0000-7000-8000-000000000001"
	for _, tc := range []struct {
		name            string
		id              provider.ID
		token           string
		review, hook    bool
		bound           bool
		cancelPreserved bool
	}{
		{"ordinary hook", provider.Claude, rawID, false, true, false, false},
		{"ordinary with resources", provider.Codex, "codex:" + rawID, false, false, true, false},
		{"Claude review unbound", provider.Claude, rawID, true, false, false, false},
		{"Antigravity unbound", provider.Antigravity, "antigravity:" + rawID, false, false, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := state.NewStore(t.TempDir())
			a := NewAppWithStore(store)
			var starts, hooks int
			var closes atomic.Int32
			var hasOverride bool
			a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(_ string, _ string, _, _ int, overrides []string) (terminal.Pty, error) {
				starts++
				hasOverride = slices.Contains(overrides, "THEONE_TEST=fixture")
				return newShutdownPty(), nil
			})
			t.Cleanup(func() { a.terms.CloseAll() })
			a.launch.startPTYFn = func(string, string, string) error { hooks++; return nil }
			a.adoptions.cancelled[tc.token] = struct{}{}
			spec := provider.LaunchSpec{}
			if !tc.hook {
				spec.Env = []string{"THEONE_TEST=fixture"}
				spec.Close = func() { closes.Add(1) }
			}
			// The two launch paths retain their own lock/cleanup scopes.
			a.launch.mu.Lock()
			err := a.startPreparedAgentPTY(tc.token, tc.id, "fixture", t.TempDir(), spec, tc.review)
			a.launch.mu.Unlock()
			if err != nil {
				t.Fatal(err)
			}
			_, canceled := a.adoptions.cancelled[tc.token]
			if canceled != tc.cancelPreserved {
				t.Fatal("adoption cancellation policy changed:", canceled)
			}
			if tc.hook {
				if hooks != 1 || starts != 0 {
					t.Fatal("ordinary zero-resource launch must retain the injected hook", hooks, starts)
				}
				return
			}
			if hooks != 0 || starts != 1 || !hasOverride || closes.Load() != 0 {
				t.Fatal("registration or ownership changed", hooks, starts, hasOverride, closes.Load())
			}
			ids, err := store.LoadOpen()
			if err != nil || (tc.bound && !reflect.DeepEqual(ids, []string{tc.token})) || (!tc.bound && len(ids) != 0) {
				t.Fatal("restore binding changed:", ids, err)
			}
			a.terms.Kill(tc.token)
			if closes.Load() != 1 {
				t.Fatal("cleanup did not transfer to Manager exactly once:", closes.Load())
			}
		})
	}
}

func TestPreparedLaunchFailuresReleaseSpecInBothLaunchPaths(t *testing.T) {
	for _, id := range []provider.ID{provider.Codex, provider.Antigravity} {
		for _, missingCommand := range []bool{false, true} {
			name := string(id) + "/pty"
			if missingCommand {
				name = string(id) + "/command"
			}
			t.Run(name, func(t *testing.T) {
				store := state.NewStore(t.TempDir())
				a := NewAppWithStore(store)
				starts, closes := 0, 0
				a.lookPath = func(string) (string, error) {
					if missingCommand {
						return "", errors.New("fixture CLI missing")
					}
					return "fixture.exe", nil
				}
				a.providers = provider.NewRegistry()
				spec := provider.LaunchSpec{Command: "fixture", Close: func() { closes++ }}
				if id == provider.Antigravity {
					spec.Command = "agy"
					spec.Args = []string{"--settings", "fixture"}
				}
				if err := a.providers.Register(&coordinatorLaunchFixture{id: id, spec: spec}); err != nil {
					t.Fatal(err)
				}
				a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen, func(string, string, int, int, []string) (terminal.Pty, error) {
					starts++
					return nil, errors.New("fixture PTY failure")
				})
				token := "new-" + string(id) + "-fixture"
				if err := a.startAgentPTY(token, id, nil, t.TempDir()); err == nil {
					t.Fatal("failed launch accepted")
				}
				if closes != 1 || a.terms.IsRunning(token) || (missingCommand && starts != 0) || (!missingCommand && starts != 1) {
					t.Fatal("failed launch cleanup changed", starts, closes)
				}
				if len(a.launch.pending) != 0 {
					t.Fatal("failed preparation retained pending launch")
				}
			})
		}
	}
}
