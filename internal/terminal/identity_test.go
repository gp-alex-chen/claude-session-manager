package terminal

import (
	"errors"
	"reflect"
	"testing"
)

func TestBindIdentityUsesOpaqueIDsAndHonorsReplace(t *testing.T) {
	var persisted []string
	m := NewManagerWithStart(Callbacks{}, func(ids []string) error { persisted = ids; return nil }, nil)
	m.terms["new-runtime"] = &ptyRef{pty: &fakePty{}}
	m.terms["saved-runtime"] = &ptyRef{pty: &fakePty{}}
	if err := m.BindIdentity("new-runtime", "", false); err == nil {
		t.Fatal("empty binding must use UnbindIdentity")
	}
	if err := m.BindIdentity("new-runtime", "saved-runtime", false); err == nil {
		t.Fatal("identity already in use by another terminal")
	}
	if err := m.BindIdentity("new-runtime", "opaque:identity/part", false); err != nil {
		t.Fatal(err)
	}
	if err := m.BindIdentity("new-runtime", "replacement", false); err == nil || !m.IsSession("new-runtime", "opaque:identity/part") {
		t.Fatal("non-replacing bind changed existing identity", err)
	}
	if err := m.BindIdentity("new-runtime", "replacement", true); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(persisted, []string{"replacement", "saved-runtime"}) {
		t.Fatal("replacement not persisted", persisted)
	}
	if err := m.UnbindIdentity("saved-runtime"); err != nil || !reflect.DeepEqual(m.OpenIDs(), []string{"replacement"}) {
		t.Fatal("explicit unbind leaked canonical runtime token", err, m.OpenIDs())
	}
}

func TestCloseAllOptionsCaptureMergesAndFinishesBeforeCleanup(t *testing.T) {
	for _, fail := range []bool{false, true} {
		t.Run(map[bool]string{false: "saved", true: "save-failure"}[fail], func(t *testing.T) {
			sentinel := errors.New("fixture save error")
			var snapshots [][]string
			var finished []bool
			captures, cleaned := 0, 0
			m := NewManagerWithStart(Callbacks{}, func(ids []string) error {
				snapshots = append(snapshots, ids)
				if len(finished) != 0 || cleaned != 0 {
					t.Error("finish/cleanup ran before persistence")
				}
				if fail {
					return sentinel
				}
				return nil
			}, nil)
			for _, token := range []string{"new-static", "new-capture", "old-canonical", "new-forget"} {
				m.terms[token] = &ptyRef{pty: &fakePty{}, resourceClose: func() {
					if !reflect.DeepEqual(finished, []bool{true}) {
						t.Error("cleanup preceded successful capture finish")
					}
					cleaned++
				}}
			}
			m.terms["closed"] = &ptyRef{pty: &fakePty{}, closed: true}
			m.terms["nil"] = nil
			m.persistIDByToken["new-capture"] = "old-live"
			m.persistIDByToken["new-forget"] = "old-forget"
			if fail {
				m.persistDirty = true
				m.persistRetryIDs = []string{"previous-live-retry"}
			}
			original := append([]string(nil), m.OpenIDs()...)
			options := CloseAllOptions{
				Pending: []string{"pending", "captured", ""},
				Forget:  []string{"new-forget"},
				ExtraBindings: map[string]string{
					"new-static": "opaque:static", "new-capture": "old-extra",
					"old-canonical": "old-static", "new-forget": "forgot-static",
					"closed": "closed-id", "missing": "missing-id", "nil": "nil-id",
				},
				SaveFirst: true,
				CaptureExtra: func() (map[string]string, func(bool)) {
					captures++
					return map[string]string{
							"new-capture": "captured", "old-canonical": "",
							"new-forget": "forgot-captured", "missing": "missing-captured",
						}, func(saved bool) {
							finished = append(finished, saved)
							if cleaned != 0 {
								t.Error("capture finish ran after cleanup")
							}
						}
				},
			}
			err := m.CloseAllWithOptions(options)
			for _, snapshot := range snapshots {
				if !reflect.DeepEqual(snapshot, []string{"captured", "opaque:static", "pending"}) {
					t.Fatal("wrong merged exit snapshot", snapshot)
				}
			}
			if captures != 1 || !reflect.DeepEqual(finished, []bool{!fail}) {
				t.Fatal("capture was not finished exactly once", captures, finished)
			}
			if fail {
				if !errors.Is(err, sentinel) || len(snapshots) != 2 || cleaned != 0 || m.exitSnapshot ||
					!reflect.DeepEqual(m.OpenIDs(), original) || !m.persistDirty ||
					!reflect.DeepEqual(m.persistRetryIDs, []string{"previous-live-retry"}) {
					t.Fatal("failed pre-save changed live ownership", err, snapshots, cleaned, m.OpenIDs())
				}
				return
			}
			if err != nil || len(snapshots) != 1 || cleaned != 4 || len(m.OpenIDs()) != 0 || !m.exitSnapshot {
				t.Fatal("committed close did not retire all live terminals", err, cleaned)
			}
			if err := m.CloseAllWithOptions(options); err != nil || captures != 1 || len(snapshots) != 1 {
				t.Fatal("repeated close recreated exit snapshot", err)
			}
		})
	}
}

func TestCloseAllOptionsCaptureRequiresSaveFirstAndSnapshotWork(t *testing.T) {
	captures, saves := 0, 0
	m := NewManagerWithStart(Callbacks{}, func([]string) error { saves++; return nil }, nil)
	options := CloseAllOptions{
		ExtraBindings: map[string]string{"missing": "identity"},
		CaptureExtra: func() (map[string]string, func(bool)) {
			captures++
			return nil, nil
		},
	}
	if err := m.CloseAllWithOptions(options); err == nil {
		t.Fatal("capture without save-first was accepted")
	}
	options.SaveFirst = true
	if err := m.CloseAllWithOptions(options); err != nil || captures != 0 || saves != 0 {
		t.Fatal("extra entries alone recreated a snapshot", err, captures, saves)
	}
}
