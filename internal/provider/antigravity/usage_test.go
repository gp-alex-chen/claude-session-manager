package antigravity

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

const (
	agUsageID     = "01900000-0000-7000-8000-000000000001"
	toolRow       = `{"step_index":3,"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","tool_calls":[{}],"input_tokens":7,"cache_read_tokens":90,"output_tokens":3}` + "\n"
	checkpointRow = `{"step_index":4,"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","input_tokens":10,"cache_read_tokens":8,"output_tokens":2}` + "\n"
)

func writeUsageLog(t *testing.T, path, data string, appendOnly bool) {
	t.Helper()
	flag := os.O_TRUNC
	if appendOnly {
		flag = os.O_APPEND
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|flag, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString(data)
	if closeErr := f.Close(); err != nil || closeErr != nil {
		t.Fatal(err, closeErr)
	}
}

type usageByteCounter struct {
	io.ReaderAt
	bytes int
}

func (r *usageByteCounter) ReadAt(p []byte, off int64) (int, error) {
	n, err := r.ReaderAt.ReadAt(p, off)
	r.bytes += n
	return n, err
}

func TestAGUsageReadsOnlyAppendedBytesAndBoundedFileSamples(t *testing.T) {
	path := filepath.Join(t.TempDir(), "transcript.jsonl")
	var cursor usageCursor
	read := func() int {
		t.Helper()
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			t.Fatal(err)
		}
		counter := &usageByteCounter{ReaderAt: f}
		if err := cursor.scan(context.Background(), counter, info); err != nil {
			t.Fatal(err)
		}
		return counter.bytes
	}
	body := strings.Repeat(toolRow, 1000)
	writeUsageLog(t, path, body, false)
	if read() < len(body) || cursor.count != 1000 {
		t.Fatal("incomplete first scan")
	}
	if read() != 0 {
		t.Fatal("unchanged file read again")
	}
	writeUsageLog(t, path, checkpointRow, true)
	if n := read(); n > len(checkpointRow)+2048 || cursor.count != 1001 {
		t.Fatalf("incremental read got %d bytes and %d requests", n, cursor.count)
	}
	// Same file ID, larger size, identical previous tail, changed start.
	writeUsageLog(t, path, strings.Replace(body, "90", "10", 1)+checkpointRow+toolRow, false)
	read()
	if cursor.count != 1002 || cursor.total.TotalTokens() != 100040 {
		t.Fatalf("rewrite mistaken for append: %+v", cursor)
	}
}

func TestAGUsageIncrementalCountsCompleteCallsAcrossRewindAndCompaction(t *testing.T) {
	path := filepath.Join(t.TempDir(), "transcript.jsonl")
	ctx := context.Background()
	var cursor usageCursor
	read := func(count int, total int64) {
		t.Helper()
		if err := cursor.read(ctx, path); err != nil {
			t.Fatal(err)
		}
		if cursor.count != count || cursor.total.TotalTokens() != total {
			t.Fatalf("got %+v, want %d requests / %d tokens", cursor, count, total)
		}
	}
	// The first call is outside the 4 MiB review excerpt. Never filter by text.
	writeUsageLog(t, path, toolRow+`{"type":"USER_INPUT","content":"`+strings.Repeat("a", 5<<20)+`"}`+"\n"+checkpointRow[:34], false)
	read(1, 100)
	read(1, 100)
	writeUsageLog(t, path, checkpointRow[34:]+strings.Replace(toolRow, "90", "0", 1), true)
	read(3, 130)
	if cursor.latest.TotalTokens() != 10 || cursor.total.CacheReadInputTokens != 98 {
		t.Fatal(cursor)
	}
	// A shorter file and an atomic replacement (even if larger) both restart at zero.
	writeUsageLog(t, path, checkpointRow, false)
	read(1, 20)
	writeUsageLog(t, path+".new", toolRow+toolRow, false)
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
	read(2, 200)
	writeUsageLog(t, path, strings.Replace(toolRow, "90", "80", 1)+toolRow+checkpointRow, false)
	read(3, 210)
}

func TestAGUsageInvalidCallsAreNotZeroAndCannotOverflow(t *testing.T) {
	path := filepath.Join(t.TempDir(), "transcript.jsonl")
	var cursor usageCursor
	writeUsageLog(t, path, "bad json\n"+strings.Replace(toolRow, "DONE", "ACTIVE", 1)+
		strings.Replace(toolRow, "90", "-1", 1)+strings.Replace(toolRow, "90", "null", 1)+
		strings.Replace(toolRow, "90", "9007199254740991", 1)+strings.Replace(toolRow, "MODEL", "USER", 1), false)
	if err := cursor.read(context.Background(), path); err != nil || cursor.count != 0 {
		t.Fatal(err, cursor)
	}
	writeUsageLog(t, path, `{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","input_tokens":0,"cache_read_tokens":0,"output_tokens":0}`+"\n", true)
	if err := cursor.read(context.Background(), path); err != nil || cursor.count != 1 || cursor.total.TotalTokens() != 0 || !cursor.incomplete {
		t.Fatal(err, cursor)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := cursor.read(ctx, path); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

// Use the actual launch, identity, event and shutdown paths with controlled notifications.
func TestAGUsageWatchLifecycle(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		home := t.TempDir()
		path := filepath.Join(home, ".gemini", "antigravity-cli", "brain", agUsageID, ".system_generated", "logs", "transcript.jsonl")
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		writeUsageLog(t, path, toolRow, false)
		events := make(chan provider.Event, 16)
		var statuses, changes *fakeSnapshotWatch
		p := newSnapshotWatchAdapter(t, func(ctx context.Context, _ string) (<-chan struct{}, error) {
			statuses = newFakeSnapshotWatch(ctx)
			return statuses.changes, nil
		}, Config{Getenv: func(string) string { return home }, EventSink: func(e provider.Event) {
			if e.Kind == provider.EventUsageChanged {
				events <- e
			}
		}})
		p.watchUsage = func(ctx context.Context, got string) (<-chan struct{}, error) {
			if got != path {
				t.Errorf("unexpected path %s", got)
			}
			changes = newFakeSnapshotWatch(ctx)
			return changes.changes, nil
		}
		ctx := context.Background()
		token := "new-antigravity-usage"
		spec, r := prepareSnapshotWatch(t, p, token)
		defer spec.Close()
		publish := func(id string) {
			t.Helper()
			if err := WriteSnapshot(strings.NewReader(`{"conversation_id":"`+id+`","agent_state":"idle"}`), r.snapshotPath); err != nil {
				t.Fatal(err)
			}
			statuses.changes <- struct{}{}
			synctest.Wait()
		}
		get := func(want int64, stale bool) {
			t.Helper()
			s, err := p.Usage(ctx, agUsageID, r.dir)
			if err != nil || !s.SessionFound || s.ProjectFound || s.Provider != "antigravity" || s.SessionTotal.TotalTokens() != want || s.Latest == nil || s.Stale != stale {
				t.Fatalf("want %d stale=%v, got %+v, %v", want, stale, s, err)
			}
		}
		checkEvent := func() {
			t.Helper()
			if len(events) != 1 {
				t.Fatalf("want one usage notification, got %d", len(events))
			}
			e := <-events
			if e.Provider != provider.Antigravity || e.SessionID != agUsageID || e.RuntimeToken != token {
				t.Fatal(e)
			}
		}
		if s, _ := p.Usage(ctx, agUsageID, r.dir); s.SessionFound || changes != nil {
			t.Fatal("unconfirmed identity used")
		}
		publish(agUsageID)
		get(100, false)
		checkEvent()
		for _, id := range []string{"../invalid", agUsageID} {
			if s, _ := p.Usage(ctx, id, "wrong-dir"); s.SessionFound {
				t.Fatal("wrong target accepted")
			}
		}
		writeUsageLog(t, path, checkpointRow, true)
		<-time.After(time.Minute)
		get(100, false) // healthy watch and UI reads must not re-open the file
		changes.changes <- struct{}{}
		changes.changes <- struct{}{}
		synctest.Wait()
		<-time.After(299 * time.Millisecond)
		get(100, false)
		<-time.After(time.Millisecond)
		synctest.Wait()
		checkEvent()
		get(120, false)
		s, _ := p.Usage(ctx, agUsageID, r.dir)
		if s.SessionRequestCount != 2 || s.Latest.OutputTokens != 2 {
			t.Fatal(s)
		}
		s.Latest.OutputTokens = 1234
		s, _ = p.Usage(ctx, agUsageID, r.dir)
		if s.Latest.OutputTokens != 2 {
			t.Fatal("mutable summary leaked")
		}
		changes.changes <- struct{}{}
		synctest.Wait()
		<-time.After(time.Second)
		synctest.Wait()
		if len(events) != 0 {
			t.Fatal("duplicate notification emitted usage")
		}
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
		changes.changes <- struct{}{}
		synctest.Wait()
		<-time.After(time.Second)
		synctest.Wait()
		get(120, true)
		checkEvent()
		writeUsageLog(t, path, toolRow, false)
		changes.close()
		synctest.Wait()
		<-time.After(5 * time.Second)
		synctest.Wait()
		get(100, false)
		checkEvent()
		publish("01900000-0000-7000-8000-000000000002")
		checkEvent()
		if s, _ := p.Usage(ctx, agUsageID, r.dir); s.SessionFound {
			t.Fatal("old identity retained")
		}
		if _, ok := <-changes.changes; ok {
			t.Fatal("switched watch still live")
		}
		spec.Close()
		if s, _ := p.Usage(ctx, agUsageID, r.dir); s.SessionFound {
			t.Fatal("closed runtime retained")
		}
	})
}
