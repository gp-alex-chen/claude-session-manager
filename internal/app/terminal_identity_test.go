package app

import (
	"context"
	"reflect"
	"sort"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	codexprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/codex"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

type identityStatusFixture struct {
	*codexprovider.Adapter
	row       agent.AgentInfo
	confirmed bool
	queries   int
}

func (p *identityStatusFixture) Status(context.Context) ([]agent.AgentInfo, error) {
	return []agent.AgentInfo{p.row}, nil
}

func (p *identityStatusFixture) RestorableSessions(context.Context, bool) ([]string, error) {
	p.queries++
	if p.confirmed {
		return []string{p.row.SessionID}, nil
	}
	return nil, nil
}

func TestCodexStatusCannotMutateMisclassifiedRuntime(t *testing.T) {
	for _, token := range []string{
		"01900000-0000-7000-8000-000000000099",
		"antigravity:01900000-0000-7000-8000-000000000098",
		"codex:invalid",
	} {
		for _, confirmed := range []bool{false, true} {
			t.Run(token+map[bool]string{false: "/unconfirmed", true: "/confirmed"}[confirmed], func(t *testing.T) {
				a, store, _, root := testApp(t)
				p := &identityStatusFixture{
					Adapter: codexprovider.New(nil),
					row: agent.AgentInfo{
						SessionID:    "01900000-0000-7000-8000-000000000001",
						RuntimeToken: token,
					},
					confirmed: confirmed,
				}
				if err := a.providers.Register(p); err != nil {
					t.Fatal(err)
				}
				a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen,
					func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
				defer a.terms.CloseAll()
				if err := a.terms.Start(token, "fixture", root); err != nil {
					t.Fatal(err)
				}
				a.reconcileRestorableIdentities(context.Background(), true)
				rows := a.GetAgents()
				ids, err := store.LoadOpen()
				if err != nil || !reflect.DeepEqual(ids, []string{token}) || !a.terms.IsSession(token, token) {
					t.Fatalf("misclassified status changed an unrelated runtime: %v, %v", ids, err)
				}
				if len(rows) != 1 || rows[0].Restorable || p.queries != 0 {
					t.Fatal("invalid runtime acquired restore authority", rows)
				}
			})
		}
	}
}

type exitCaptureFixture struct {
	*codexprovider.Adapter
	bindings map[string]string
	finished []bool
}

func (p *exitCaptureFixture) CaptureUpdateReferences(context.Context) (map[string]string, func(bool), error) {
	return p.bindings, func(saved bool) { p.finished = append(p.finished, saved) }, nil
}

func TestFinishTerminalsValidatesNativeBindingsBeforePersisting(t *testing.T) {
	a, store, _, root := testApp(t)
	const agKey = "antigravity:01900000-0000-7000-8000-000000000001"
	const agSame = "antigravity:01900000-0000-7000-8000-000000000002"
	const agMismatch = "antigravity:01900000-0000-7000-8000-000000000003"
	const codexKey = "codex:01900000-0000-7000-8000-000000000004"
	const oldCodex = "codex:01900000-0000-7000-8000-000000000005"
	const claudeKey = "01900000-0000-7000-8000-000000000006"
	const wrongAG = "antigravity:01900000-0000-7000-8000-000000000009"
	const wrongCodex = "codex:01900000-0000-7000-8000-000000000010"
	ag := map[string]string{
		"new-antigravity-valid": agKey,
		agSame:                  agSame,
		agMismatch:              wrongAG, // canonical runtime may not switch identity
		"new-antigravity-empty": "",
		"new-antigravity-wrong": wrongCodex,
		"new-antigravity-bad":   "antigravity:%zz",
		"new-antigravity-gone":  agKey,
		"new-codex-valid":       agKey,
		claudeKey:               agKey,
	}
	p := &exitCaptureFixture{Adapter: codexprovider.New(nil), bindings: map[string]string{
		"new-codex-valid": codexKey,
		oldCodex:          "", // suppress the old restored thread
		"new-codex-wrong": wrongAG,
		"new-codex-bad":   "codex:invalid",
		"new-codex-gone":  codexKey,
		claudeKey:         codexKey,
	}}
	if err := a.providers.Register(p); err != nil {
		t.Fatal(err)
	}
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen,
		func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	defer a.terms.CloseAll()
	for _, token := range []string{
		"new-antigravity-valid", agSame, agMismatch,
		"new-antigravity-empty", "new-antigravity-wrong", "new-antigravity-bad",
		"new-codex-valid", "new-codex-wrong", "new-codex-bad",
	} {
		if err := a.terms.StartUnboundWithOptions(token, "fixture", root, nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	for _, token := range []string{oldCodex, claudeKey} {
		if err := a.terms.Start(token, "fixture", root); err != nil {
			t.Fatal(err)
		}
	}
	// Use distinct identities for nonexistent tokens so deduplication cannot
	// hide an accidental resurrection.
	ag["new-antigravity-gone"] = "antigravity:01900000-0000-7000-8000-000000000007"
	p.bindings["new-codex-gone"] = "codex:01900000-0000-7000-8000-000000000008"
	if err := a.finishTerminals(ag, a.lifecycle.id, true); err != nil {
		t.Fatal(err)
	}
	want := []string{agKey, agSame, codexKey, claudeKey}
	sort.Strings(want)
	got, err := store.LoadOpen()
	if err != nil || !reflect.DeepEqual(got, want) || !reflect.DeepEqual(p.finished, []bool{true}) {
		t.Fatalf("exit identities=%v, want=%v, capture=%v err=%v", got, want, p.finished, err)
	}
	if len(a.terms.OpenIDs()) != 0 {
		t.Fatal("terminals remained open after successful save")
	}
}

func TestExitBindingFiltersKeepExactProviderRules(t *testing.T) {
	const ag = "antigravity:01900000-0000-7000-8000-000000000001"
	const codex = "codex:01900000-0000-7000-8000-000000000002"
	agInput := map[string]string{
		"new-antigravity-valid": ag,
		ag:                      ag,
		"antigravity:01900000-0000-7000-8000-000000000003": ag,
		"new-antigravity-empty":                            "",
		"new-antigravity-invalid":                          "antigravity:%zz",
		"new-antigravity-wrong":                            codex,
		"new-codex-other":                                  ag,
	}
	if got := filterAntigravityExitBindings(agInput); !reflect.DeepEqual(got, map[string]string{"new-antigravity-valid": ag, ag: ag}) {
		t.Fatal("changed AG exit rules", got)
	}
	codexInput := map[string]string{
		"new-codex-valid":       codex,
		"new-codex-wrong":       ag,
		"new-codex-invalid":     "codex:bad",
		"new-antigravity-other": codex,
		codex:                   "",
		// The exit path historically accepts the native runtime prefix,
		// whereas live status binding separately validates the runtime key.
		"codex:invalid": "",
	}
	if got := filterCodexExitBindings(codexInput); !reflect.DeepEqual(got, map[string]string{"new-codex-valid": codex, codex: "", "codex:invalid": ""}) {
		t.Fatal("changed Codex exit rules", got)
	}
}

func TestAdoptionAndClaudeConfirmationRejectInvalidRuntimeTokens(t *testing.T) {
	a, store, _, root := testApp(t)
	a.terms = terminal.NewManagerWithStart(terminal.Callbacks{}, store.SaveOpen,
		func(string, string, int, int, []string) (terminal.Pty, error) { return newShutdownPty(), nil })
	defer a.terms.CloseAll()
	for _, token := range []string{"ordinary-runtime", "new-codex-native", "new-antigravity-native"} {
		if err := a.terms.Start(token, "fixture", root); err != nil {
			t.Fatal(err)
		}
	}
	for _, token := range []string{"codex:invalid", "bad&token"} {
		if err := a.terms.StartUnboundWithOptions(token, "fixture", root, nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	for _, token := range []string{"ordinary-runtime", "new-codex-native", "new-antigravity-native"} {
		if err := a.AdoptSession(token, "real-session"); err == nil {
			t.Fatal("invalid runtime was adopted", token)
		}
	}
	for _, token := range []string{"new-codex-native", "new-antigravity-native", "codex:invalid", "bad&token"} {
		if err := a.bindConfirmedClaudeReview(token); err == nil {
			t.Fatal("invalid Claude review token confirmed", token)
		}
	}
	got, err := store.LoadOpen()
	if err != nil || !reflect.DeepEqual(got, []string{"ordinary-runtime"}) {
		t.Fatal("invalid binding changed persistence", got, err)
	}
}

func (p *identityStatusFixture) Snapshot(ctx context.Context) ([]agent.AgentInfo, error) {
	return p.Status(ctx)
}

func (p *identityStatusFixture) RestorationIdentities() []provider.RestorationIdentity {
	return []provider.RestorationIdentity{{RuntimeToken: p.row.RuntimeToken, SessionID: p.row.SessionID, Sequence: 1, Revision: 1}}
}
func (p *identityStatusFixture) GuardRestorationIdentity(provider.RestorationIdentity) (func(), bool) {
	return nil, true
}
