package app

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

func reviewFilesFixture(t *testing.T, project bool) (*App, *fileTaskProvider, state.ReviewSession, state.ReviewReport) {
	t.Helper()
	a, p, _ := fileTaskApp(t, provider.Codex)
	rec := state.ReviewSession{ID: "review-files", ParentID: "codex:" + p.id, ParentName: "Original A", RuntimeToken: "child", ChildID: "codex:" + p.id, Dir: p.dir, Provider: "codex", Requirement: "check"}
	if project {
		rec.ReportPath, _ = reviewfs.Path(rec.Dir, rec.ID, "report.md")
		if err := reviewfs.Ensure(rec.Dir, rec.ID, true); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.store.PutReviewSession(rec); err != nil {
		t.Fatal(err)
	}
	path, _ := a.reviewReportPath(rec)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("report V1"), 0600); err != nil {
		t.Fatal(err)
	}
	report, err := a.CaptureReviewReport(rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	return a, p, rec, report
}

func TestReviewFilesKeepLegacyLocationAndPersistProjectLocation(t *testing.T) {
	for _, project := range []bool{false, true} {
		a, _, rec, report := reviewFilesFixture(t, project)
		view, err := a.GetReviewFeedbackView(rec.ID)
		if err != nil || view.Report.ID != report.ID {
			t.Fatal(view, err)
		}
		expected, _ := a.reviewReportPath(rec)
		if view.ReportPath != expected {
			t.Fatal(view.ReportPath, expected)
		}
		if project && !strings.Contains(expected, filepath.Join(rec.Dir, ".theone", "reviews")) {
			t.Fatal(expected)
		}
		restored := state.NewStore(rec.Dir)
		doc, err := restored.Reviews()
		if err != nil || doc.Sessions[0].ReportPath != rec.ReportPath {
			t.Fatal(doc, err)
		}
	}
}

func TestReviewFeedbackFileReferencesReportAndOnlySendsThroughFileTask(t *testing.T) {
	a, p, rec, v1 := reviewFilesFixture(t, true)
	os.WriteFile(rec.ReportPath, []byte("report V2 must not replace the confirmed version"), 0600)
	v2, err := a.CaptureReviewReport(rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	req := ReviewFeedbackRequest{ReviewID: rec.ID, ReportID: v1.ID, Body: "用户补充意见", Instruction: "只需核对并反馈"}
	if _, err = a.SaveReviewFeedbackFile(req); err == nil {
		t.Fatal("supplement referenced a changed report version")
	}
	req.ReportID = v2.ID
	file, err := a.SaveReviewFeedbackFile(req)
	if err != nil {
		t.Fatal(err)
	}
	content, _ := os.ReadFile(file.Path)
	if !strings.Contains(string(content), v2.ID) || !strings.Contains(string(content), req.Body) || !strings.Contains(string(content), rec.ReportPath) || strings.Contains(string(content), "report V2") || strings.Contains(strings.ToLower(string(content)), "sha256") || strings.Contains(string(content), v2.Hash) {
		t.Fatal(string(content))
	}
	if filepath.Base(file.Path) != "feedback-"+shortMaterialHash(file.Hash)+".md" {
		t.Fatal("feedback file did not use 12-char short hash", file.Path)
	}
	if filepath.Dir(file.Path) != filepath.Dir(rec.ReportPath) {
		t.Fatal("feedback outside project report directory", file.Path)
	}
	same, err := a.SaveReviewFeedbackFile(req)
	if err != nil || same.Path != file.Path {
		t.Fatal(same, err)
	}
	doc, _ := a.store.Reviews()
	tasks, _ := a.store.FileTasks()
	if len(doc.Feedback) != 0 || len(tasks) != 0 || p.sent != 0 {
		t.Fatal("saving must not queue or send", doc.Feedback, tasks, p.sent)
	}
	item, err := a.PrepareFileInstruction(FileInstructionRequest{Target: rec.ParentID, Path: file.Path, ExpectedHash: file.Hash, Instruction: "处理此反馈文件"})
	if err != nil {
		t.Fatal(err)
	}
	result, err := a.SendFileInstruction(item.ID, false)
	if err != nil || result.Stage != "accepted" || p.sent != 1 {
		t.Fatal(result, err)
	}
	view, err := a.GetReviewFeedbackView(rec.ID)
	if err != nil || len(view.FileTasks) != 1 || view.FileTasks[0].ID != item.ID {
		t.Fatal(view, err)
	}
	os.WriteFile(file.Path, []byte("tampered"), 0600)
	if _, err = a.SaveReviewFeedbackFile(req); err == nil {
		t.Fatal("existing confirmed file was overwritten")
	}
	if _, err = a.PrepareFileInstruction(FileInstructionRequest{Target: rec.ParentID, Path: file.Path, ExpectedHash: file.Hash, Instruction: "check"}); err == nil {
		t.Fatal("changed confirmed file accepted")
	}
}

func TestReviewFeedbackFileDoesNotDuplicateLegacyPendingDelivery(t *testing.T) {
	a, _, rec, report := reviewFilesFixture(t, true)
	req := ReviewFeedbackRequest{ReviewID: rec.ID, ReportID: report.ID, Body: report.Body, Instruction: "check"}
	old, err := a.store.QueueReviewFeedback(state.ReviewFeedback{ID: "old", ReviewID: rec.ID, ReportID: report.ID, Body: req.Body, Instruction: req.Instruction})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = a.SaveReviewFeedbackFile(req); err == nil {
		t.Fatal("legacy queued feedback silently duplicated")
	}
	if _, err = a.SaveReviewFeedbackFile(ReviewFeedbackRequest{ReviewID: rec.ID, ReportID: report.ID}); err == nil {
		t.Fatal("blank report delivery bypassed a matching legacy queue")
	}
	if err = a.CancelReviewFeedback(old.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = a.SaveReviewFeedbackFile(req); err != nil {
		t.Fatal(err)
	}
}

func TestReviewFeedbackWithoutOpinionsUsesReportFileAndRejectsChangedVersion(t *testing.T) {
	for _, project := range []bool{false, true} {
		a, p, rec, report := reviewFilesFixture(t, project)
		req := ReviewFeedbackRequest{ReviewID: rec.ID, ReportID: report.ID}
		file, err := a.SaveReviewFeedbackFile(req)
		path, _ := a.reviewReportPath(rec)
		if err != nil || file.Path != path || file.Hash != state.ReviewTextHash(report.Body) {
			t.Fatal("blank opinions must reference the original report", file, err)
		}
		entries, _ := os.ReadDir(filepath.Dir(path))
		if len(entries) != 1 || entries[0].Name() != "report.md" {
			t.Fatal("blank opinions generated a duplicate feedback file", entries)
		}
		doc, _ := a.store.Reviews()
		tasks, _ := a.store.FileTasks()
		if len(doc.Feedback) != 0 || len(tasks) != 0 || p.sent != 0 {
			t.Fatal("preparing a report must not queue or send")
		}
		os.WriteFile(path, []byte("\ufeff"+report.Body), 0600)
		file, err = a.SaveReviewFeedbackFile(ReviewFeedbackRequest{ReviewID: rec.ID, ReportID: report.ID, Body: " \n\t"})
		if err != nil || file.Hash != state.ReviewTextHash("\ufeff"+report.Body) || file.Size != int64(len("\ufeff"+report.Body)) {
			t.Fatal("BOM must be kept in the actual file hash", file, err)
		}
		item, err := a.PrepareFileInstruction(FileInstructionRequest{Target: rec.ParentID, Path: file.Path, ExpectedHash: file.Hash, Instruction: "读取审核报告并反馈核对结果"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = a.SendFileInstruction(item.ID, false); err != nil {
			t.Fatal(err)
		}
		view, err := a.GetReviewFeedbackView(rec.ID)
		if err != nil || len(view.FileTasks) != 1 || view.FileTasks[0].ID != item.ID {
			t.Fatal(view, err)
		}
		os.WriteFile(path, []byte("changed report"), 0600)
		if _, err = a.SaveReviewFeedbackFile(req); err == nil {
			t.Fatal("a changed report was silently sent as the confirmed version")
		}
	}
}

type reviewFileReader struct{ *fileTaskProvider }

func (*reviewFileReader) ReadReviewText(context.Context, string, string) (provider.ReviewText, error) {
	return provider.ReviewText{Text: "native result", Source: "native fixture", SourceID: "native-step"}, nil
}

func TestProjectReviewFallbackCreatesReportWithoutOverwritingSavedFile(t *testing.T) {
	a, p, _ := fileTaskApp(t, provider.Codex)
	a.providers = provider.NewRegistry()
	a.providers.Register(&reviewFileReader{p})
	rec := state.ReviewSession{ID: "fallback", ParentID: "codex:" + p.id, RuntimeToken: "child", ChildID: "codex:" + p.id, Dir: p.dir, Provider: "codex", Requirement: "check"}
	rec.ReportPath, _ = reviewfs.Path(rec.Dir, rec.ID, "report.md")
	if err := a.store.PutReviewSession(rec); err != nil {
		t.Fatal(err)
	}
	report, err := a.CaptureReviewReport(rec.ID)
	if err != nil || report.Body != "native result" || report.Source != "native fixture" {
		t.Fatal(report, err)
	}
	body, _ := os.ReadFile(rec.ReportPath)
	if string(body) != "native result" {
		t.Fatal(string(body))
	}
	os.WriteFile(rec.ReportPath, []byte("saved by B"), 0600)
	report, err = a.CaptureReviewReport(rec.ID)
	if err != nil || report.Body != "saved by B" {
		t.Fatal(report, err)
	}
}
