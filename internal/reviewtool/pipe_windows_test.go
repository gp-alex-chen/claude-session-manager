package reviewtool

import (
	"context"
	"os"
	"testing"
	"time"
)

func TestReviewPipeDeliversArgumentsAndStopsWithSession(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	received := make(chan uint32, 1)
	pipe, done, err := Listen(ctx, func(ctx context.Context, pid uint32, req Request) Result {
		received <- pid
		return Result{Status: "accepted", Message: req.Feedback}
	})
	if err != nil {
		t.Fatal(err)
	}
	client, stop := context.WithTimeout(ctx, 5*time.Second)
	defer stop()
	result := call(client, pipe, Request{Feedback: "审核结果"})
	if result.Status != "accepted" || result.Message != "审核结果" || int(<-received) != os.Getpid() {
		t.Fatal(result)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("listener outlived review")
	}
	if r := call(context.Background(), pipe, Request{}); r.Status == "accepted" {
		t.Fatal("closed endpoint accepted another request")
	}
}
func TestReviewCLIRejectsInvalidInputOutsideSession(t *testing.T) {
	t.Setenv("THEONE_REVIEW_PIPE", "")
	if r := call(context.Background(), "", Request{}); r.Status != "rejected" {
		t.Fatal(r)
	}
}
