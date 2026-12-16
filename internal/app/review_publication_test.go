package app

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

func publicationFixture(t *testing.T, kind provider.ID, legacy bool) (*App, state.ReviewSession, string) {
	t.Helper()
	a, store, _, _ := testApp(t)
	rec := state.ReviewSession{ID: "review-publication", ParentID: "12345678-abcd-ef01-2345-6789abcdef01", RuntimeToken: "review-runtime", ChildID: "01900000-0000-7000-8000-000000000001", Dir: t.TempDir(), Provider: string(kind), Requirement: "check"}
	if kind != provider.Claude {
		rec.ChildID = string(kind) + ":" + rec.ChildID
	}
	if !legacy {
		var err error
		rec.ReportPath, err = reviewfs.Path(rec.Dir, rec.ID, "report.md")
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := store.PutReviewSession(rec); err != nil {
		t.Fatal(err)
	}
	path, err := a.reviewReportPath(rec)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	return a, rec, path
}

func writePublicationFile(t *testing.T, path, text string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
}

func writePublicationReceipt(t *testing.T, path, id, hash string) {
	t.Helper()
	data, err := json.Marshal(map[string]string{"reviewId": id, "sha256": hash})
	if err != nil {
		t.Fatal(err)
	}
	writePublicationFile(t, filepath.Join(filepath.Dir(path), "report.ready.json"), string(data))
}

func publicationEvents(d *eventDispatcher) []deliveryChange {
	var receipts []deliveryChange
	for _, e := range d.take().delivery {
		if e.Kind == "review_report" {
			receipts = append(receipts, e)
		}
	}
	return receipts
}

func writeMinimalPublicationReceipt(t *testing.T, path, id string) {
	t.Helper()
	data, err := json.Marshal(map[string]string{"reviewId": id})
	if err != nil {
		t.Fatal(err)
	}
	writePublicationFile(t, filepath.Join(filepath.Dir(path), "report.ready.json"), string(data))
}

func TestReviewPublicationMinimalReceiptConfirmsAndTracksEdits(t *testing.T) {
	a, rec, path := publicationFixture(t, provider.Antigravity, false)
	d := a.currentEvents()
	observer := newReviewReportObserver(a, context.Background(), d, rec, false)
	receiptPath := filepath.Join(filepath.Dir(path), "report.ready.json")

	const v1 = "# 精简回执报告 V1\n"
	t1 := time.Date(2026, 12, 16, 14, 0, 0, 0, time.UTC)
	writePublicationFile(t, path, v1)
	if err := os.Chtimes(path, t1, t1); err != nil {
		t.Fatal(err)
	}
	observer.scan()
	if len(publicationEvents(d)) != 0 {
		t.Fatal("report without receipt should not deliver")
	}

	writeMinimalPublicationReceipt(t, path, rec.ID)
	if err := os.Chtimes(receiptPath, t1, t1); err != nil {
		t.Fatal(err)
	}
	observer.scan()
	doc, err := a.store.Reviews()
	events := publicationEvents(d)
	if err != nil || len(doc.Reports) != 1 || doc.Reports[0].Body != v1 || len(events) != 1 {
		t.Fatalf("minimal receipt did not deliver V1: %+v %+v %v", doc.Reports, events, err)
	}
	// Repeated scan does not replay.
	observer.scan()
	if len(publicationEvents(d)) != 0 {
		t.Fatal("minimal receipt replayed V1")
	}

	// Updating report.md without rewriting receipt does not confirm draft.
	const v2 = "# 精简回执报告 V2\n"
	t2 := t1.Add(2 * time.Second)
	writePublicationFile(t, path, v2)
	if err := os.Chtimes(path, t2, t2); err != nil {
		t.Fatal(err)
	}
	observer.scan()
	if len(publicationEvents(d)) != 0 {
		t.Fatal("stale minimal receipt confirmed newer report draft")
	}

	// Rewriting minimal receipt confirms V2 and triggers one delivery event.
	writeMinimalPublicationReceipt(t, path, rec.ID)
	if err := os.Chtimes(receiptPath, t2, t2); err != nil {
		t.Fatal(err)
	}
	observer.scan()
	doc, _ = a.store.Reviews()
	events = publicationEvents(d)
	if len(doc.Reports) != 2 || doc.Reports[1].Body != v2 || len(events) != 1 {
		t.Fatalf("refreshed minimal receipt did not deliver V2: %+v %+v", doc.Reports, events)
	}
}

func TestReviewPublicationConfirmsExactNewContentIndependentlyOfAgent(t *testing.T) {
	for _, kind := range []provider.ID{provider.Claude, provider.Codex, provider.Antigravity} {
		t.Run(string(kind), func(t *testing.T) {
			a, rec, path := publicationFixture(t, kind, false)
			d := a.currentEvents()
			observer := newReviewReportObserver(a, context.Background(), d, rec, false)
			const v1 = "\ufeff# 完整报告 V1\n核验通过。\n"
			writePublicationFile(t, path, v1)
			assertNone := func() {
				t.Helper()
				observer.scan()
				doc, err := a.store.Reviews()
				if err != nil || len(doc.Reports) != 0 || len(publicationEvents(d)) != 0 {
					t.Fatalf("unconfirmed report became a delivery: %+v, %v", doc.Reports, err)
				}
			}
			assertNone() // Ordinary writes do not assert delivery.
			writePublicationFile(t, filepath.Join(filepath.Dir(path), "report.ready.json"), `{"reviewId":`)
			assertNone()
			writePublicationReceipt(t, path, "another-review", state.ReviewTextHash(v1))
			assertNone()
			writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(strings.TrimPrefix(v1, "\ufeff")))
			assertNone() // The receipt must hash exact bytes, including a BOM.
			writePublicationReceipt(t, path, rec.ID, strings.ToUpper(state.ReviewTextHash(v1)))
			observer.scan()
			doc, err := a.store.Reviews()
			events := publicationEvents(d)
			if err != nil || len(doc.Reports) != 1 || doc.Reports[0].Body != strings.TrimPrefix(v1, "\ufeff") || len(events) != 1 || events[0].ReviewID != rec.ID || events[0].ReportID != doc.Reports[0].ID {
				t.Fatalf("validated report not delivered: %+v, %+v, %v", doc.Reports, events, err)
			}
			observer.scan()
			if len(publicationEvents(d)) != 0 {
				t.Fatal("same receipt replayed")
			}
			const v2 = "# New review result\n"
			writePublicationFile(t, path, v2)
			observer.scan()
			if len(publicationEvents(d)) != 0 {
				t.Fatal("old receipt confirmed an edited report")
			}
			writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(v2))
			observer.scan()
			doc, _ = a.store.Reviews()
			events = publicationEvents(d)
			if len(doc.Reports) != 2 || len(events) != 1 || events[0].ReportID != doc.Reports[1].ID || doc.Sessions[0].ReportID != events[0].ReportID {
				t.Fatalf("second publication not confirmed: %+v, %+v", doc, events)
			}
			latest := doc.Sessions[0].ReportID
			writePublicationFile(t, path, v1)
			writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(v1))
			observer.scan()
			doc, _ = a.store.Reviews()
			if len(doc.Reports) != 2 || doc.Sessions[0].ReportID != latest || len(publicationEvents(d)) != 0 {
				t.Fatal("historical receipt selected another version or replayed", doc)
			}
		})
	}
}

func TestReviewPublicationRecoversLegacyAndProjectReportsWithoutReplaying(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		a, rec, path := publicationFixture(t, provider.Codex, legacy)
		writePublicationFile(t, path, "valid before startup")
		writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash("valid before startup"))
		d := a.currentEvents()
		newReviewReportObserver(a, context.Background(), d, rec, true).scan()
		doc, err := a.store.Reviews()
		if err != nil || len(doc.Reports) != 1 || len(publicationEvents(d)) != 0 {
			t.Fatal("startup did not recover silently", doc, err)
		}
		// A fresh Store must read the persisted version, not just an in-memory dedupe flag.
		legacyPath, _ := a.store.ReviewMaterialPath(rec.ID, "report")
		a = NewAppWithStore(state.NewStore(filepath.Dir(filepath.Dir(filepath.Dir(legacyPath)))))
		d = a.currentEvents()
		observer := newReviewReportObserver(a, context.Background(), d, rec, true)
		observer.scan()
		if len(publicationEvents(d)) != 0 {
			t.Fatal("persisted receipt replayed")
		}
		writePublicationFile(t, path, "new after startup")
		writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash("new after startup"))
		observer.scan()
		if len(publicationEvents(d)) != 1 {
			t.Fatal("new delivery after startup was lost")
		}
	}
}

func TestReviewPublicationRejectsInvalidContentAndDoesNotRepeatManualCapture(t *testing.T) {
	a, rec, path := publicationFixture(t, provider.Claude, false)
	d := a.currentEvents()
	observer := newReviewReportObserver(a, context.Background(), d, rec, false)
	for _, body := range []string{"", " \n", "bad\x00text", "\xff", strings.Repeat("a", (64<<10)+1)} {
		writePublicationFile(t, path, body)
		writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(body))
		if observer.scan() {
			t.Fatal("invalid content caused a retry polling loop")
		}
	}
	doc, _ := a.store.Reviews()
	if len(doc.Reports) != 0 || len(publicationEvents(d)) != 0 {
		t.Fatal("invalid report became a delivery", doc)
	}
	writePublicationFile(t, path, "a valid report")
	writePublicationFile(t, filepath.Join(filepath.Dir(path), "report.ready.json"), strings.Repeat(" ", 1025))
	observer.scan()
	if len(publicationEvents(d)) != 0 {
		t.Fatal("oversized receipt became a delivery")
	}
	manual, err := a.CaptureReviewReport(rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(manual.Body))
	observer.scan()
	doc, _ = a.store.Reviews()
	if len(doc.Reports) != 1 || doc.Sessions[0].ReportID != manual.ID || len(publicationEvents(d)) != 0 {
		t.Fatal("manual capture followed by receipt duplicated the same report", doc)
	}
}

func TestReviewPublicationRequiresDurableCommitAndRetainsStartupBaselineOnRetry(t *testing.T) {
	for _, historical := range []bool{false, true} {
		a, rec, path := publicationFixture(t, provider.Antigravity, false)
		d := a.currentEvents()
		observer := newReviewReportObserver(a, context.Background(), d, rec, historical)
		writePublicationFile(t, path, "confirmed report")
		writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash("confirmed report"))
		legacyPath, _ := a.store.ReviewMaterialPath(rec.ID, "report")
		docPath := filepath.Join(filepath.Dir(filepath.Dir(filepath.Dir(legacyPath))), "reviews.json")
		valid, err := os.ReadFile(docPath)
		if err != nil {
			t.Fatal(err)
		}
		writePublicationFile(t, docPath, "invalid document fixture")
		if !observer.scan() || len(publicationEvents(d)) != 0 {
			t.Fatal("a failed state commit must be retriable and silent")
		}
		writePublicationFile(t, docPath, string(valid))
		observer.scan()
		doc, err := a.store.Reviews()
		wantEvents := 1
		if historical {
			wantEvents = 0
		}
		if err != nil || len(doc.Reports) != 1 || len(publicationEvents(d)) != wantEvents {
			t.Fatal("recovered commit had wrong delivery semantics", historical, doc, err)
		}
	}
}

func TestReviewPublicationCannotCommitForDeletedOrPendingDeletion(t *testing.T) {
	for _, pending := range []bool{false, true} {
		a, rec, path := publicationFixture(t, provider.Codex, false)
		d := a.currentEvents()
		observer := newReviewReportObserver(a, context.Background(), d, rec, false)
		writePublicationFile(t, path, "new report")
		writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash("new report"))
		var err error
		if pending {
			err = a.store.BeginReviewDeletion(rec.ID, rec.ChildID)
		} else {
			err = a.store.DeleteReviewSession(rec.ID)
		}
		if err != nil {
			t.Fatal(err)
		}
		observer.scan()
		doc, err := a.store.Reviews()
		if err != nil || len(doc.Reports) != 0 || len(publicationEvents(d)) != 0 {
			t.Fatal("late publication committed for a deleted relation", doc, err)
		}
	}
}

func TestReviewPublicationWatcherAutomaticallyConfirmsAndStops(t *testing.T) {
	a, rec, path := publicationFixture(t, provider.Antigravity, false)
	ctx, cancel := context.WithCancel(context.Background())
	a.lifecycle.ctx = ctx
	d := a.currentEvents()
	done := make(chan struct{})
	go func() { defer close(done); a.runReviewFeedback(ctx) }()
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("publication worker failed to stop")
		}
	}()
	// The existing review journal's initial invalidation establishes the scan.
	select {
	case <-d.wake:
		_ = d.take()
	case <-time.After(5 * time.Second):
		t.Fatal("review watcher did not initialize")
	}
	waitReceipt := func(reviewID string) {
		t.Helper()
		deadline := time.After(5 * time.Second)
		for {
			select {
			case <-d.wake:
				for _, receipt := range publicationEvents(d) {
					if receipt.ReviewID == reviewID && receipt.ReportID != "" {
						return
					}
				}
			case <-deadline:
				t.Fatal("no automatic report delivery after filesystem publication", reviewID)
			}
		}
	}
	// The first new publication of an already saved review must animate too.
	writePublicationFile(t, path, "first delivery after startup")
	writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash("first delivery after startup"))
	waitReceipt(rec.ID)
	// Publish on a newly added review, not a historical startup receipt.
	newRec := rec
	newRec.ID = "new-review"
	newRec.RuntimeToken = "new-review-runtime"
	newRec.ChildID = "antigravity:01900000-0000-7000-8000-000000000002"
	newRec.ReportPath, _ = reviewfs.Path(newRec.Dir, newRec.ID, "report.md")
	if err := reviewfs.Ensure(newRec.Dir, newRec.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := a.store.PutReviewSession(newRec); err != nil {
		t.Fatal(err)
	}
	writePublicationFile(t, newRec.ReportPath, "automatically published")
	writePublicationReceipt(t, newRec.ReportPath, newRec.ID, state.ReviewTextHash("automatically published"))
	waitReceipt(newRec.ID)
	writePublicationFile(t, path, "second delivery after startup")
	writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash("second delivery after startup"))
	waitReceipt(rec.ID)
}

func TestReviewPublicationEmitsReturnEventWhenAnotherInstancePersistedReportFirst(t *testing.T) {
	a1, rec, path := publicationFixture(t, provider.Codex, false)
	legacyPath, err := a1.store.ReviewMaterialPath(rec.ID, "report")
	if err != nil {
		t.Fatal(err)
	}
	storeDir := filepath.Dir(filepath.Dir(filepath.Dir(legacyPath)))
	a2 := NewAppWithStore(state.NewStore(storeDir))
	a2.providers = a2.newProviderRegistry(false)

	d1, d2 := a1.currentEvents(), a2.currentEvents()
	obs1 := newReviewReportObserver(a1, context.Background(), d1, rec, true)
	obs2 := newReviewReportObserver(a2, context.Background(), d2, rec, true)
	// Initial baseline scan with no report yet.
	obs1.scan()
	obs2.scan()
	if len(publicationEvents(d1)) != 0 || len(publicationEvents(d2)) != 0 {
		t.Fatal("empty startup scan emitted report event")
	}

	// Reviewer writes report + receipt; background instance a1 wins PublishReviewReport.
	const v1 = "# Multi-instance report\n"
	writePublicationFile(t, path, v1)
	writePublicationReceipt(t, path, rec.ID, state.ReviewTextHash(v1))
	obs1.scan()
	ev1 := publicationEvents(d1)
	if len(ev1) != 1 || ev1[0].ReviewID != rec.ID || ev1[0].ReportID == "" {
		t.Fatalf("winning instance did not emit report event: %+v", ev1)
	}

	// Foreground instance a2 scans afterwards (added == false), yet must still emit once.
	obs2.scan()
	ev2 := publicationEvents(d2)
	if len(ev2) != 1 || ev2[0] != ev1[0] {
		t.Fatalf("second instance lost return event after cross-instance commit: got=%+v want=%+v", ev2, ev1)
	}
	// Repeating scan on a2 must not replay.
	obs2.scan()
	if len(publicationEvents(d2)) != 0 {
		t.Fatal("second instance replayed already announced report")
	}
}
