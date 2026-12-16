package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
)

func continuationFixture(t *testing.T, legacy bool) (*App, *fileTaskProvider, state.ReviewSession) {
	t.Helper()
	a, p, _ := fileTaskApp(t, provider.Codex)
	rec := state.ReviewSession{
		ID: "continue-review", ParentID: "12345678-abcd-ef01-2345-6789abcdef01", ParentName: "原会话",
		ChildID: "codex:" + p.id, RuntimeToken: p.token, Provider: "codex", Dir: p.dir,
		Requirement: "首次审核要求", Handoff: "首次交付说明",
	}
	if !legacy {
		var err error
		rec.ReportPath, err = reviewfs.Write(rec.Dir, rec.ID, "report.md", "上轮报告")
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := a.store.PutReviewSession(rec); err != nil {
		t.Fatal(err)
	}
	return a, p, rec
}

func TestSaveReviewContinuationKeepsTheOriginalReviewAndReport(t *testing.T) {
	for _, tc := range []struct {
		name   string
		legacy bool
	}{{"project report", false}, {"legacy report", true}} {
		t.Run(tc.name, func(t *testing.T) {
			a, p, rec := continuationFixture(t, tc.legacy)
			req := ReviewContinuationRequest{ReviewID: rec.ID, ParentID: rec.ParentID, Requirement: "复核本轮修改\n核验结果", Handoff: "交付文件：fixes.md"}
			prepared, err := a.SaveReviewContinuationFile(req)
			if err != nil {
				t.Fatal(err)
			}
			reportPath, err := a.reviewReportPath(rec)
			if err != nil {
				t.Fatal(err)
			}
			content, err := os.ReadFile(prepared.File.Path)
			if err != nil {
				t.Fatal(err)
			}
			if prepared.TargetID != rec.ChildID || prepared.Provider != rec.Provider || prepared.Dir != rec.Dir ||
				string(content) != prepared.Body || prepared.File.Hash != state.ReviewTextHash(string(content)) {
				t.Fatalf("unexpected continuation: %+v", prepared)
			}
			for _, value := range []string{req.Requirement, req.Handoff, rec.ParentID, reportPath, filepath.Join(filepath.Dir(reportPath), "report.ready.json"), `{"reviewId":"` + rec.ID + `"}`} {
				if !strings.Contains(prepared.Body, value) {
					t.Fatalf("material is missing %q: %s", value, prepared.Body)
				}
			}
			for _, forbidden := range []string{"sha256", "sha-256", "文件摘要"} {
				if strings.Contains(strings.ToLower(prepared.Body), forbidden) {
					t.Fatalf("material should not mention %q: %s", forbidden, prepared.Body)
				}
			}
			if filepath.Base(prepared.File.Path) != "continue-"+shortMaterialHash(prepared.File.Hash)+".md" {
				t.Fatal(prepared.File.Path)
			}
			if !tc.legacy {
				report, err := os.ReadFile(rec.ReportPath)
				if err != nil || string(report) != "上轮报告" {
					t.Fatal(string(report), err)
				}
			}
			same, err := a.SaveReviewContinuationFile(req)
			if err != nil || same.File != prepared.File {
				t.Fatal(same, err)
			}
			stored, err := a.store.Reviews()
			tasks, tasksErr := a.store.FileTasks()
			if err != nil || tasksErr != nil || len(stored.Sessions) != 1 || stored.Sessions[0] != rec || len(tasks) != 0 || p.sent != 0 {
				t.Fatal(stored.Sessions, tasks, p.sent, err, tasksErr)
			}
			req.ParentID = "unrelated"
			if _, err := a.SaveReviewContinuationFile(req); err == nil {
				t.Fatal("another original session was allowed to continue the review")
			}
		})
	}
}

func TestReviewContinuationFileTaskTargetsTheRecordedChildAndChecksItBeforeDispatch(t *testing.T) {
	for _, forgetReview := range []bool{false, true} {
		a, p, rec := continuationFixture(t, false)
		prepared, err := a.SaveReviewContinuationFile(ReviewContinuationRequest{
			ReviewID: rec.ID, ParentID: rec.ParentID, Requirement: "复核第二轮",
		})
		if err != nil {
			t.Fatal(err)
		}
		req := FileInstructionRequest{
			ReviewID: rec.ID, Target: rec.ChildID, Path: prepared.File.Path,
			ExpectedHash: prepared.File.Hash, Instruction: "按文件要求复审",
		}
		wrong := req
		wrong.Target = rec.ParentID
		if _, err := a.PrepareFileInstruction(wrong); err == nil {
			t.Fatal("continuation accepted its original session as the recipient")
		}
		savedDir := p.dir
		p.dir = t.TempDir()
		if _, err := a.PrepareFileInstruction(req); err == nil {
			t.Fatal("continuation accepted a different working directory")
		}
		p.dir = savedDir
		item, err := a.PrepareFileInstruction(req)
		if err != nil || item.ReviewID != rec.ID {
			t.Fatal(item, err)
		}
		if strings.Contains(strings.ToLower(item.Text), "sha256") || strings.Contains(item.Text, prepared.File.Hash) {
			t.Fatalf("file instruction text leaked hash: %s", item.Text)
		}
		// Legacy 64-char hash filename remains accepted during upgrade transitions.
		legacyPath, err := reviewfs.Write(rec.Dir, rec.ID, "continue-"+prepared.File.Hash+".md", prepared.Body)
		if err != nil {
			t.Fatal(err)
		}
		if err := a.checkReviewContinuationFile(rec.ID, rec.ChildID, p.dir, InstructionFile{Path: legacyPath, Hash: prepared.File.Hash, Size: prepared.File.Size}); err != nil {
			t.Fatalf("legacy full-hash continuation filename rejected: %v", err)
		}
		if forgetReview {
			p.beforeDispatch = func() {
				if err := a.store.DeleteReviewSession(rec.ID); err != nil {
					t.Fatal(err)
				}
			}
		}
		result, err := a.SendFileInstruction(item.ID, false)
		if err != nil {
			t.Fatal(err)
		}
		if forgetReview {
			if result.Stage != "canceled" || p.sent != 0 {
				t.Fatal(result, p.sent)
			}
			continue
		}
		if result.Stage != "accepted" || p.sent != 1 || !strings.Contains(p.text, prepared.File.Path) {
			t.Fatal(result, p.sent, p.text)
		}
		replayed, err := a.SendFileInstruction(item.ID, false)
		if err != nil || replayed.Stage != "accepted" || p.sent != 1 {
			t.Fatal(replayed, p.sent, err)
		}
	}
}
