package state

import (
	"fmt"
	"os"
	"testing"
)

func workflowStore(t *testing.T) *Store {
	t.Helper()
	s := NewStore(t.TempDir())
	if err := s.PutReviewSession(ReviewSession{ID: "review", ParentID: "parent", RuntimeToken: "child", Dir: t.TempDir(), Requirement: "check", Handoff: "original delivery"}); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestReviewReportVersionsAndFeedbackAreImmutableAcrossRestart(t *testing.T) {
	s := workflowStore(t)
	r, err := s.PutReviewReport(ReviewReport{ID: "r1", ReviewID: "review", Body: "first report", Source: "native", SourceID: "turn1"})
	if err != nil {
		t.Fatal(err)
	}
	duplicate, err := s.PutReviewReport(ReviewReport{ID: "unused", ReviewID: "review", Body: r.Body, Source: "native", SourceID: "turn1"})
	if err != nil || duplicate.ID != r.ID {
		t.Fatalf("duplicate=%+v err=%v", duplicate, err)
	}
	feedback, err := s.QueueReviewFeedback(ReviewFeedback{ID: "f1", ReviewID: "review", ReportID: r.ID, Body: "user edited report", Instruction: "check and fix"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.PutReviewReport(ReviewReport{ID: "r2", ReviewID: "review", Body: "new report", Source: "native", SourceID: "turn2"}); err != nil {
		t.Fatal(err)
	}
	restarted := NewStore(s.dir)
	again, err := restarted.QueueReviewFeedback(ReviewFeedback{ID: "f2", ReviewID: "review", ReportID: r.ID, Body: feedback.Body, Instruction: feedback.Instruction})
	if err != nil || again.ID != feedback.ID || again.ParentID != "parent" {
		t.Fatalf("feedback=%+v err=%v", again, err)
	}
	doc, err := restarted.Reviews()
	if err != nil || len(doc.Reports) != 2 || len(doc.Feedback) != 1 || doc.Reports[0].Body != "first report" || doc.Sessions[0].Handoff != "original delivery" {
		t.Fatalf("doc=%+v err=%v", doc, err)
	}
	if _, err = restarted.PutReviewReport(ReviewReport{ID: "unused-again", ReviewID: "review", Body: r.Body, Source: "native", SourceID: "turn1"}); err != nil {
		t.Fatal(err)
	}
	doc, _ = restarted.Reviews()
	if doc.Sessions[0].ReportID != r.ID || len(doc.Reports) != 2 {
		t.Fatalf("V1/V2/V1 selected wrong version: %+v", doc)
	}
}

func TestReviewPublicationConcurrentStoresCommitOneVersion(t *testing.T) {
	s := workflowStore(t)
	doc, err := s.Reviews()
	if err != nil || len(doc.Sessions) != 1 {
		t.Fatal(doc, err)
	}
	rec := doc.Sessions[0]
	type result struct {
		report ReviewReport
		added  bool
		err    error
	}
	start := make(chan struct{})
	results := make(chan result, 2)
	for i := range 2 {
		other := NewStore(s.dir)
		go func() {
			<-start
			report, added, err := other.PublishReviewReport(rec, ReviewReport{ID: fmt.Sprintf("result-%d", i), ReviewID: rec.ID, Body: "same confirmed content", SourceID: fmt.Sprintf("source-%d", i)})
			results <- result{report, added, err}
		}()
	}
	close(start)
	a, b := <-results, <-results
	if a.err != nil || b.err != nil || a.added == b.added || a.report.ID != b.report.ID {
		t.Fatalf("publication not atomically deduplicated: %+v %+v", a, b)
	}
	doc, err = NewStore(s.dir).Reviews()
	if err != nil || len(doc.Reports) != 1 || doc.Sessions[0].ReportID != a.report.ID {
		t.Fatal(doc, err)
	}
}

func TestReviewFeedbackClaimRechecksRelationshipAndDeletion(t *testing.T) {
	for _, change := range []string{"delete", "parent", "report"} {
		t.Run(change, func(t *testing.T) {
			s := workflowStore(t)
			report, _ := s.PutReviewReport(ReviewReport{ID: "r", ReviewID: "review", Body: "report"})
			item, err := s.QueueReviewFeedback(ReviewFeedback{ID: "f", ReviewID: "review", ReportID: report.ID, Body: "approved", Instruction: "process"})
			if err != nil {
				t.Fatal(err)
			}
			if change == "delete" {
				if err = s.DeleteReviewSession("review"); err != nil {
					t.Fatal(err)
				}
			} else {
				s.mutateReviews(func(doc *ReviewState) error {
					if change == "parent" {
						doc.Sessions[0].ParentID = "changed"
					} else {
						doc.Reports = nil
					}
					return nil
				})
			}
			claimed, err := s.TransitionReviewFeedback(item.ID, "queued", "dispatching", "send", "")
			if claimed {
				t.Fatalf("claimed after %s: %v", change, err)
			}
			doc, _ := s.Reviews()
			if change == "delete" && doc.Feedback[0].Stage != "canceled" {
				t.Fatal(doc.Feedback)
			}
		})
	}
}

func TestReviewDispatchLeaseSerializesRecoveryWithAnActiveSender(t *testing.T) {
	s := workflowStore(t)
	report, _ := s.PutReviewReport(ReviewReport{ID: "r", ReviewID: "review", Body: "report"})
	s.QueueReviewFeedback(ReviewFeedback{ID: "f", ReviewID: "review", ReportID: report.ID, Body: "approved", Instruction: "process"})
	claimed, release, done, recovered := make(chan struct{}), make(chan struct{}), make(chan error, 1), make(chan error, 1)
	go func() {
		done <- s.WithReviewDispatchLock(func() error {
			if _, err := s.TransitionReviewFeedback("f", "queued", "dispatching", "sending", ""); err != nil {
				return err
			}
			close(claimed)
			<-release
			_, err := s.TransitionReviewFeedback("f", "dispatching", "accepted", "received", "turn")
			return err
		})
	}()
	<-claimed
	other := NewStore(s.dir)
	go func() { recovered <- other.RecoverReviewFeedback() }()
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if err := <-recovered; err != nil {
		t.Fatal(err)
	}
	doc, _ := s.Reviews()
	if doc.Feedback[0].Stage != "accepted" {
		t.Fatal(doc.Feedback)
	}
}

func TestReviewFeedbackRecoveryNeverRequeuesAnAttemptedSend(t *testing.T) {
	s := workflowStore(t)
	r, _ := s.PutReviewReport(ReviewReport{ID: "r", ReviewID: "review", Body: "report"})
	for _, id := range []string{"queued", "attempted", "accepted"} {
		if _, err := s.QueueReviewFeedback(ReviewFeedback{ID: id, ReviewID: "review", ReportID: r.ID, Body: id, Instruction: "process"}); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"attempted", "accepted"} {
		if changed, err := s.TransitionReviewFeedback(id, "queued", "dispatching", "sending", ""); err != nil || !changed {
			t.Fatalf("claim=%v %v", changed, err)
		}
	}
	if _, err := s.TransitionReviewFeedback("accepted", "dispatching", "accepted", "received", "turn"); err != nil {
		t.Fatal(err)
	}
	restarted := NewStore(s.dir)
	if err := restarted.RecoverReviewFeedback(); err != nil {
		t.Fatal(err)
	}
	doc, _ := restarted.Reviews()
	for i, stage := range []string{"queued", "unknown", "accepted"} {
		if doc.Feedback[i].Stage != stage {
			t.Fatal(doc.Feedback)
		}
	}
	if changed, err := restarted.TransitionReviewFeedback("attempted", "queued", "dispatching", "again", ""); err != nil || changed {
		t.Fatalf("unknown was claimed again: %v %v", changed, err)
	}
}

func TestReviewMaterialsStayInOwnedDirectoryAndPreserveContent(t *testing.T) {
	s := workflowStore(t)
	if _, err := s.WriteReviewMaterial("../project", "report", "bad"); err == nil {
		t.Fatal("path traversal accepted")
	}
	path, err := s.WriteReviewMaterial("review", "report", "# Review\noriginal body\n")
	if err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(path)
	if err != nil || string(body) != "# Review\noriginal body\n" {
		t.Fatalf("body=%q err=%v", body, err)
	}
}
