package terminal

import (
	"bytes"
	"encoding/base64"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

type fakeBatchTimer struct {
	clock   *fakeBatchClock
	due     time.Time
	fn      func()
	stopped bool
	fired   bool
}

func (t *fakeBatchTimer) Stop() bool {
	t.clock.mu.Lock()
	defer t.clock.mu.Unlock()
	if t.stopped || t.fired {
		return false
	}
	t.stopped = true
	return true
}

type fakeBatchClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []*fakeBatchTimer
}

func newFakeBatchClock() *fakeBatchClock {
	return &fakeBatchClock{now: time.Date(2026, 12, 16, 14, 0, 0, 0, time.UTC)}
}

func (c *fakeBatchClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeBatchClock) AfterFunc(d time.Duration, fn func()) batchTimer {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &fakeBatchTimer{
		clock: c,
		due:   c.now.Add(d),
		fn:    fn,
	}
	c.timers = append(c.timers, t)
	return t
}

func (c *fakeBatchClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	target := c.now
	c.mu.Unlock()

	for {
		var next *fakeBatchTimer
		c.mu.Lock()
		for _, t := range c.timers {
			if t.stopped || t.fired || t.due.After(target) {
				continue
			}
			if next == nil || t.due.Before(next.due) {
				next = t
			}
		}
		if next != nil {
			next.fired = true
		}
		c.mu.Unlock()
		if next == nil {
			return
		}
		next.fn()
	}
}

func (c *fakeBatchClock) activeTimerCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for _, t := range c.timers {
		if !t.stopped && !t.fired {
			n++
		}
	}
	return n
}

func (c *fakeBatchClock) lastTimer() *fakeBatchTimer {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.timers) == 0 {
		return nil
	}
	return c.timers[len(c.timers)-1]
}

// controlledPty lets synctest-driven tests precisely synchronize Read/Close
// interleavings without wall-clock sleeps.
type controlledPty struct {
	input         chan []byte
	closed        chan struct{}
	readCanReturn chan struct{}
	closeOnce     sync.Once
}

func newControlledPty(bufCap int) *controlledPty {
	return &controlledPty{
		input:         make(chan []byte, bufCap),
		closed:        make(chan struct{}),
		readCanReturn: make(chan struct{}),
	}
}

func (p *controlledPty) Read(b []byte) (int, error) {
	select {
	case data, ok := <-p.input:
		if !ok {
			return 0, io.EOF
		}
		return copy(b, data), nil
	case <-p.closed:
		<-p.readCanReturn
		return 0, io.EOF
	}
}

func (*controlledPty) Write(b []byte) (int, error) { return len(b), nil }
func (*controlledPty) Resize(int, int) error       { return nil }
func (p *controlledPty) Close() error {
	p.closeOnce.Do(func() { close(p.closed) })
	return nil
}

func TestOutputBatcherLeadingEdgeAndWindowCoalescing(t *testing.T) {
	clk := newFakeBatchClock()
	var emitted []string
	b := newOutputBatcher(12*time.Millisecond, 64*1024, 128*1024, clk, func(chunk []byte) {
		emitted = append(emitted, string(chunk))
	})
	defer b.Close()

	// Empty writes are ignored and do not consume the leading edge.
	b.Write(nil)
	b.Write([]byte{})
	if len(emitted) != 0 {
		t.Fatalf("empty write emitted %v", emitted)
	}

	// First chunk emits immediately without waiting for the coalescing window.
	b.Write([]byte("a"))
	if len(emitted) != 1 || emitted[0] != "a" {
		t.Fatalf("leading-edge emit = %v, want [a]", emitted)
	}

	// Subsequent chunks within the 12ms window coalesce without pushing back the deadline.
	clk.Advance(2 * time.Millisecond)
	b.Write([]byte("b"))
	clk.Advance(4 * time.Millisecond)
	b.Write([]byte("c"))
	clk.Advance(5 * time.Millisecond) // t = 11ms
	if len(emitted) != 1 {
		t.Fatalf("coalesced chunks emitted early at 11ms: %v", emitted)
	}
	if got := clk.activeTimerCount(); got != 1 {
		t.Fatalf("active timers = %d, want 1", got)
	}

	// Reaching t = 12ms flushes "bc" in a single emit.
	clk.Advance(1 * time.Millisecond)
	if len(emitted) != 2 || emitted[1] != "bc" {
		t.Fatalf("window flush = %v, want [a bc]", emitted)
	}

	// After idling past the window, the next write gets leading-edge delivery again.
	clk.Advance(20 * time.Millisecond)
	b.Write([]byte("d"))
	if len(emitted) != 3 || emitted[2] != "d" {
		t.Fatalf("post-idle leading-edge emit = %v, want [a bc d]", emitted)
	}
}

func TestOutputBatcherMaxBytesTriggersImmediateBoundedFlush(t *testing.T) {
	clk := newFakeBatchClock()
	var emitted []string
	b := newOutputBatcher(12*time.Millisecond, 8, 16, clk, func(chunk []byte) {
		emitted = append(emitted, string(chunk))
	})
	defer b.Close()

	// Leading-edge emit to enter the coalescing window.
	b.Write([]byte("0"))
	clk.Advance(1 * time.Millisecond)

	// Reusing the caller's read buffer must not corrupt buffered bytes.
	scratch := []byte("abcd")
	b.Write(scratch)
	copy(scratch, "XXXX")
	if len(emitted) != 1 {
		t.Fatalf("unexpected early emit: %v", emitted)
	}
	firstTimer := clk.lastTimer()

	// Pushing 6 more bytes reaches 10 >= maxBytes(8): emit 8 immediately, keep 2 pending.
	b.Write([]byte("efghij"))
	if len(emitted) != 2 || emitted[1] != "abcdefgh" {
		t.Fatalf("maxBytes emit = %v, want [0 abcdefgh]", emitted)
	}
	if firstTimer == nil || !firstTimer.stopped {
		t.Fatal("previous pending timer was not stopped on maxBytes flush")
	}

	// Remaining 2 bytes flush when their window expires.
	clk.Advance(11 * time.Millisecond)
	if len(emitted) != 2 {
		t.Fatalf("tail flushed early: %v", emitted)
	}
	clk.Advance(1 * time.Millisecond)
	if len(emitted) != 3 || emitted[2] != "ij" {
		t.Fatalf("tail flush = %v, want [0 abcdefgh ij]", emitted)
	}

	// Single oversized write (> maxPending) is split into bounded chunks, with remainder buffered.
	clk.Advance(1 * time.Millisecond)
	b.Write([]byte("0123456789ABCDEFGHI")) // 19 bytes -> 8 + 8 immediately, 3 buffered
	if len(emitted) != 5 || emitted[3] != "01234567" || emitted[4] != "89ABCDEF" {
		t.Fatalf("oversized write emit = %v", emitted)
	}
	b.Close()
	if len(emitted) != 6 || emitted[5] != "GHI" {
		t.Fatalf("close tail emit = %v", emitted)
	}
}

func TestOutputBatcherDisabledWindowEmitsImmediately(t *testing.T) {
	clk := newFakeBatchClock()
	var emitted []string
	b := newOutputBatcher(0, 4, 8, clk, func(chunk []byte) {
		emitted = append(emitted, string(chunk))
	})
	defer b.Close()

	b.Write([]byte("ab"))
	b.Write([]byte("cd"))
	b.Write([]byte("efghij"))
	want := []string{"ab", "cd", "efgh", "ij"}
	if len(emitted) != len(want) {
		t.Fatalf("emitted = %v, want %v", emitted, want)
	}
	for i := range want {
		if emitted[i] != want[i] {
			t.Fatalf("emitted[%d] = %q, want %q", i, emitted[i], want[i])
		}
	}
}

func TestOutputBatcherStaleTimerCallbackIsIgnored(t *testing.T) {
	clk := newFakeBatchClock()
	var emitted []string
	b := newOutputBatcher(12*time.Millisecond, 6, 12, clk, func(chunk []byte) {
		emitted = append(emitted, string(chunk))
	})
	defer b.Close()

	b.Write([]byte("0"))
	clk.Advance(1 * time.Millisecond)
	b.Write([]byte("ab"))
	staleTimer := clk.lastTimer()
	if staleTimer == nil {
		t.Fatal("expected pending timer")
	}

	// Trigger immediate maxBytes flush so staleTimer is superseded, leaving "gh" buffered.
	b.Write([]byte("cdefgh"))
	if len(emitted) != 2 || emitted[1] != "abcdef" {
		t.Fatalf("emitted = %v, want [0 abcdef]", emitted)
	}

	// Simulate stale timer callback racing in right after Stop().
	staleTimer.fn()
	if len(emitted) != 2 {
		t.Fatalf("stale timer callback flushed prematurely: %v", emitted)
	}

	clk.Advance(12 * time.Millisecond)
	if len(emitted) != 3 || emitted[2] != "gh" {
		t.Fatalf("expected normal timer flush for tail, got %v", emitted)
	}
}

func TestOutputBatcherCloseAndDiscardWaitForInFlightEmit(t *testing.T) {
	t.Run("close-flushes-pending-after-in-flight", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			inFirstEmit := make(chan struct{})
			releaseFirstEmit := make(chan struct{})
			var mu sync.Mutex
			var emitted []string

			b := newOutputBatcher(12*time.Millisecond, 6, 12, nil, func(chunk []byte) {
				mu.Lock()
				idx := len(emitted)
				emitted = append(emitted, string(chunk))
				mu.Unlock()
				if idx == 0 {
					close(inFirstEmit)
					<-releaseFirstEmit
				}
			})

			go b.Write([]byte("A"))
			<-inFirstEmit

			// Buffer additional bytes while emit #0 is in flight.
			b.Write([]byte("123456789"))

			closeDone := make(chan struct{})
			go func() {
				defer close(closeDone)
				b.Close()
			}()
			synctest.Wait()

			select {
			case <-closeDone:
				t.Fatal("Close returned while emit was still in flight")
			default:
			}

			close(releaseFirstEmit)
			synctest.Wait()
			<-closeDone

			// Post-close writes and repeated Close calls are safe no-ops.
			b.Write([]byte("ignored"))
			b.Close()

			mu.Lock()
			got := append([]string(nil), emitted...)
			mu.Unlock()
			want := []string{"A", "123456", "789"}
			if strings.Join(got, ",") != strings.Join(want, ",") {
				t.Fatalf("emitted = %v, want %v", got, want)
			}
		})
	})

	t.Run("discard-drops-pending-and-waits-for-in-flight", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			inFirstEmit := make(chan struct{})
			releaseFirstEmit := make(chan struct{})
			var mu sync.Mutex
			var emitted []string

			b := newOutputBatcher(12*time.Millisecond, 6, 12, nil, func(chunk []byte) {
				mu.Lock()
				idx := len(emitted)
				emitted = append(emitted, string(chunk))
				mu.Unlock()
				if idx == 0 {
					close(inFirstEmit)
					<-releaseFirstEmit
				}
			})

			go b.Write([]byte("A"))
			<-inFirstEmit
			b.Write([]byte("dropped"))

			discardDone := make(chan struct{})
			go func() {
				defer close(discardDone)
				b.Discard()
			}()
			synctest.Wait()

			select {
			case <-discardDone:
				t.Fatal("Discard returned while emit was still in flight")
			default:
			}

			close(releaseFirstEmit)
			synctest.Wait()
			<-discardDone

			b.Write([]byte("ignored"))
			b.Close()
			b.Discard()

			mu.Lock()
			got := append([]string(nil), emitted...)
			mu.Unlock()
			if len(got) != 1 || got[0] != "A" {
				t.Fatalf("emitted = %v, want [A]", got)
			}
		})
	})
}

func TestManagerOutputLifecycleNoCrossInstanceLeak(t *testing.T) {
	actions := []string{
		"Kill",
		"ClaimClose",
		"ClaimCloseThenReopen",
		"Replace",
		"KillReopen",
		"CloseAll",
		"NaturalEOF",
	}
	for _, action := range actions {
		t.Run(action, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				first, second := newControlledPty(16), newControlledPty(16)
				var mu sync.Mutex
				var trace []string
				record := func(msg string) {
					mu.Lock()
					trace = append(trace, msg)
					mu.Unlock()
				}
				m := NewManagerWithStart(Callbacks{
					Data: func(token, encoded string) {
						data, err := base64.StdEncoding.DecodeString(encoded)
						if err != nil {
							t.Errorf("invalid base64: %v", err)
							return
						}
						record(token + ":" + string(data))
					},
					Exit: func(token string, info ExitInfo) {
						if info.Killed {
							record(token + ":killed")
						} else {
							record(token + ":exit")
						}
					},
				}, nil, func(cmd, _ string, _, _ int, _ []string) (Pty, error) {
					if cmd == "first" {
						return first, nil
					}
					return second, nil
				})

				start := func(cmd string) {
					if err := m.Start("t", cmd, "."); err != nil {
						t.Fatal(err)
					}
				}

				start("first")
				first.input <- []byte("head")
				first.input <- []byte("tail")
				synctest.Wait() // head emitted, tail buffered, reader blocked on next Read

				var claimFinish func() error
				switch action {
				case "Kill":
					m.Kill("t")
				case "ClaimClose":
					var err error
					claimFinish, err = m.ClaimCloseSession("t", nil)
					if err != nil {
						t.Fatal(err)
					}
					if err = claimFinish(); err != nil {
						t.Fatal(err)
					}
				case "ClaimCloseThenReopen":
					var err error
					claimFinish, err = m.ClaimCloseSession("t", nil)
					if err != nil {
						t.Fatal(err)
					}
					start("second")
					second.input <- []byte("new")
					synctest.Wait()
					if err = claimFinish(); err != nil {
						t.Fatal(err)
					}
				case "CloseAll":
					m.CloseAll()
					record("closed")
				case "Replace":
					start("second")
					second.input <- []byte("new")
					synctest.Wait()
				case "KillReopen":
					m.Kill("t")
					start("second")
					second.input <- []byte("new")
					synctest.Wait()
				case "NaturalEOF":
					close(first.readCanReturn)
					close(first.input)
				}

				if action != "NaturalEOF" {
					close(first.readCanReturn)
				}
				synctest.Wait()

				// Advance past the coalescing window to prove no stale timer from first fires later.
				time.Sleep(20 * time.Millisecond)
				synctest.Wait()

				if action == "Replace" || action == "KillReopen" || action == "ClaimCloseThenReopen" {
					close(second.readCanReturn)
					m.CloseAll()
					synctest.Wait()
				}

				mu.Lock()
				got := strings.Join(trace, ",")
				mu.Unlock()

				for _, forbidden := range []string{"t:killed,t:tail", "t:new,t:tail", "closed,t:tail", "t:exit,t:tail"} {
					if strings.Contains(got, forbidden) {
						t.Fatalf("old data escaped its lifetime (%s): %s", forbidden, got)
					}
				}
				switch action {
				case "NaturalEOF":
					if got != "t:head,t:tail,t:exit" {
						t.Fatalf("natural exit ordering = %q, want t:head,t:tail,t:exit", got)
					}
				case "Kill", "ClaimClose":
					if got != "t:head,t:killed" {
						t.Fatalf("%s trace = %q, want t:head,t:killed", action, got)
					}
				case "CloseAll":
					if got != "t:head,closed" {
						t.Fatalf("CloseAll trace = %q, want t:head,closed", got)
					}
				case "Replace", "ClaimCloseThenReopen":
					if got != "t:head,t:new" {
						t.Fatalf("%s trace = %q, want t:head,t:new", action, got)
					}
				case "KillReopen":
					if got != "t:head,t:killed,t:new" {
						t.Fatalf("KillReopen trace = %q, want t:head,t:killed,t:new", got)
					}
				}
			})
		})
	}
}

func TestManagerKillAndReplaceWaitForInFlightOldEmit(t *testing.T) {
	for _, action := range []string{"Kill", "Replace"} {
		t.Run(action, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				first, second := newControlledPty(8), newControlledPty(8)
				inFlight := make(chan struct{})
				release := make(chan struct{})
				var mu sync.Mutex
				var trace []string
				record := func(msg string) {
					mu.Lock()
					trace = append(trace, msg)
					mu.Unlock()
				}

				m := NewManagerWithStart(Callbacks{
					Data: func(token, encoded string) {
						raw, err := base64.StdEncoding.DecodeString(encoded)
						if err != nil {
							t.Errorf("invalid base64: %v", err)
							return
						}
						text := string(raw)
						if text == "inflight" {
							record("enter:" + text)
							close(inFlight)
							<-release
							record("leave:" + text)
							return
						}
						record("data:" + text)
					},
					Exit: func(_ string, info ExitInfo) {
						if info.Killed {
							record("killed")
						}
					},
				}, nil, func(cmd, _ string, _, _ int, _ []string) (Pty, error) {
					if cmd == "first" {
						return first, nil
					}
					return second, nil
				})

				if err := m.Start("t", "first", "."); err != nil {
					t.Fatal(err)
				}
				first.input <- []byte("head")
				first.input <- []byte("inflight")
				synctest.Wait()
				time.Sleep(12 * time.Millisecond)
				<-inFlight

				// Queue more old bytes while inflight is running; they must be discarded.
				first.input <- []byte("dropped-tail")
				synctest.Wait()

				opDone := make(chan struct{})
				go func() {
					defer close(opDone)
					if action == "Kill" {
						m.Kill("t")
					} else {
						if err := m.Start("t", "second", "."); err != nil {
							t.Errorf("replacement start failed: %v", err)
						}
					}
				}()
				synctest.Wait()

				select {
				case <-opDone:
					t.Fatalf("%s returned before in-flight Data callback completed", action)
				default:
				}

				close(release)
				synctest.Wait()
				<-opDone

				if action == "Replace" {
					second.input <- []byte("new")
					synctest.Wait()
				}
				close(first.readCanReturn)
				close(second.readCanReturn)
				m.CloseAll()
				synctest.Wait()

				mu.Lock()
				got := strings.Join(trace, ",")
				mu.Unlock()

				want := "data:head,enter:inflight,leave:inflight,killed"
				if action == "Replace" {
					want = "data:head,enter:inflight,leave:inflight,data:new"
				}
				if got != want {
					t.Fatalf("trace = %q, want %q", got, want)
				}
			})
		})
	}
}

func TestOutputBatcherBackpressureBoundsPendingAndPreservesData(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newControlledPty(512)
		close(p.readCanReturn)
		gate := make(chan struct{})

		var mu sync.Mutex
		var received bytes.Buffer
		calls := 0
		maxChunk := 0

		m := NewManagerWithStart(Callbacks{
			Data: func(_, encoded string) {
				data, err := base64.StdEncoding.DecodeString(encoded)
				if err != nil {
					t.Errorf("invalid base64: %v", err)
					return
				}
				mu.Lock()
				calls++
				callNum := calls
				if len(data) > maxChunk {
					maxChunk = len(data)
				}
				if callNum > 2 {
					received.Write(data)
				}
				mu.Unlock()
				if callNum == 2 {
					<-gate
				}
			},
		}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })

		if err := m.Start("t", "first", "."); err != nil {
			t.Fatal(err)
		}
		p.input <- []byte("head")
		p.input <- []byte("hold")
		synctest.Wait()
		time.Sleep(12 * time.Millisecond)
		synctest.Wait()

		mu.Lock()
		gotCalls := calls
		mu.Unlock()
		if gotCalls != 2 {
			t.Fatalf("calls before backpressure burst = %d, want 2", gotCalls)
		}

		// Feed 512 x 8 KiB = 4 MiB while callback #2 is blocked.
		const packetCount = 512
		const packetSize = 8 * 1024
		var expected bytes.Buffer
		for i := range packetCount {
			packet := bytes.Repeat([]byte{byte('a' + i%26)}, packetSize)
			expected.Write(packet)
			p.input <- packet
		}
		synctest.Wait()

		consumed := (packetCount - len(p.input)) * packetSize
		// Bound must be at most maxPending (128 KiB) plus one in-flight Read buffer (16 KiB).
		maxAllowedRead := defaultOutputBatchMaxPending + 16*1024
		if consumed > maxAllowedRead {
			t.Fatalf("read %d bytes while consumer blocked, want <= %d", consumed, maxAllowedRead)
		}
		if len(p.input) == 0 {
			t.Fatal("upstream channel fully drained while consumer was blocked")
		}

		// Unblock consumer and verify full lossless delivery in bounded <= 64 KiB chunks.
		close(gate)
		close(p.input)
		synctest.Wait()
		time.Sleep(20 * time.Millisecond)
		synctest.Wait()
		m.CloseAll()
		synctest.Wait()

		mu.Lock()
		gotBytes := received.Bytes()
		gotMaxChunk := maxChunk
		mu.Unlock()

		if gotMaxChunk > defaultOutputBatchMaxBytes {
			t.Fatalf("maxChunk = %d, want <= %d", gotMaxChunk, defaultOutputBatchMaxBytes)
		}
		if !bytes.Equal(gotBytes, expected.Bytes()) {
			t.Fatalf("delivered payload len = %d, want %d (content mismatch)", len(gotBytes), expected.Len())
		}
	})
}

func TestOutputBatcherBackpressuredReadWakesOnExplicitClose(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newControlledPty(64)
		close(p.readCanReturn)
		gate := make(chan struct{})
		calls := 0

		m := NewManagerWithStart(Callbacks{
			Data: func(_, _ string) {
				calls++
				if calls == 2 {
					<-gate
				}
			},
		}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })

		if err := m.Start("t", "first", "."); err != nil {
			t.Fatal(err)
		}
		p.input <- []byte("head")
		p.input <- []byte("hold")
		synctest.Wait()
		time.Sleep(12 * time.Millisecond)
		synctest.Wait()

		packet := make([]byte, 8*1024)
		for range 32 {
			p.input <- packet
		}
		synctest.Wait() // reader is now blocked inside backpressured Write

		killDone := make(chan struct{})
		go func() {
			defer close(killDone)
			m.Kill("t")
		}()
		synctest.Wait()

		close(gate)
		synctest.Wait()
		<-killDone
		if m.IsRunning("t") {
			t.Fatal("terminal still running after Kill")
		}
	})
}

func TestOutputBatcherPendingDeadlineDuringSlowEmit(t *testing.T) {
	t.Run("waits-only-remaining-window-after-slow-emit", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			p := newControlledPty(8)
			close(p.readCanReturn)
			gate := make(chan struct{})
			start := time.Now()
			var mu sync.Mutex
			var times []time.Duration
			var events []string

			m := NewManagerWithStart(Callbacks{
				Data: func(_, encoded string) {
					data, err := base64.StdEncoding.DecodeString(encoded)
					if err != nil {
						t.Errorf("invalid base64: %v", err)
						return
					}
					mu.Lock()
					events = append(events, string(data))
					times = append(times, time.Since(start))
					second := len(times) == 2
					mu.Unlock()
					if second {
						<-gate
					}
				},
			}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })

			if err := m.Start("t", "first", "."); err != nil {
				t.Fatal(err)
			}
			p.input <- []byte("A")
			p.input <- []byte("B")
			synctest.Wait()
			time.Sleep(12 * time.Millisecond) // B enters slow callback at 12ms
			synctest.Wait()

			time.Sleep(1 * time.Millisecond) // t = 13ms: C arrives during slow callback
			p.input <- []byte("C")
			synctest.Wait()
			arrival := time.Since(start)

			time.Sleep(7 * time.Millisecond) // t = 20ms: B finishes (5ms left for C)
			close(gate)
			synctest.Wait()

			time.Sleep(5 * time.Millisecond) // t = 25ms: C's 12ms deadline
			synctest.Wait()

			m.CloseAll()
			synctest.Wait()

			mu.Lock()
			gotEvents := append([]string(nil), events...)
			gotTimes := append([]time.Duration(nil), times...)
			mu.Unlock()

			if strings.Join(gotEvents, ",") != "A,B,C" {
				t.Fatalf("events = %v, want [A B C]", gotEvents)
			}
			if delay := gotTimes[2] - arrival; delay != 12*time.Millisecond {
				t.Fatalf("C waited %s (delivery=%v, arrival=%s), want 12ms", delay, gotTimes, arrival)
			}
		})
	})

	t.Run("emits-immediately-when-pending-deadline-already-expired", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			p := newControlledPty(8)
			close(p.readCanReturn)
			gate := make(chan struct{})
			start := time.Now()
			var mu sync.Mutex
			var times []time.Duration
			var events []string

			m := NewManagerWithStart(Callbacks{
				Data: func(_, encoded string) {
					data, err := base64.StdEncoding.DecodeString(encoded)
					if err != nil {
						t.Errorf("invalid base64: %v", err)
						return
					}
					mu.Lock()
					events = append(events, string(data))
					times = append(times, time.Since(start))
					second := len(times) == 2
					mu.Unlock()
					if second {
						<-gate
					}
				},
			}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })

			if err := m.Start("t", "first", "."); err != nil {
				t.Fatal(err)
			}
			p.input <- []byte("A")
			p.input <- []byte("B")
			synctest.Wait()
			time.Sleep(12 * time.Millisecond)
			synctest.Wait()

			time.Sleep(1 * time.Millisecond) // t = 13ms: C arrives
			p.input <- []byte("C")
			synctest.Wait()

			time.Sleep(15 * time.Millisecond) // t = 28ms: C already waited 15ms > 12ms
			close(gate)
			synctest.Wait() // C must emit immediately upon B returning, without sleeping another window

			m.CloseAll()
			synctest.Wait()

			mu.Lock()
			gotEvents := append([]string(nil), events...)
			gotTimes := append([]time.Duration(nil), times...)
			mu.Unlock()

			if strings.Join(gotEvents, ",") != "A,B,C" {
				t.Fatalf("events = %v, want [A B C]", gotEvents)
			}
			if gotTimes[2] != 28*time.Millisecond {
				t.Fatalf("C emitted at %s, want immediate delivery at 28ms", gotTimes[2])
			}
		})
	})
}

func TestManagerReadLoopExact64KiBCapAndBinaryTailBeforeExit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newControlledPty(16)
		close(p.readCanReturn)

		var mu sync.Mutex
		var events []string
		m := NewManagerWithStart(Callbacks{
			Data: func(_, encoded string) {
				data, err := base64.StdEncoding.DecodeString(encoded)
				if err != nil {
					t.Errorf("invalid base64: %v", err)
					return
				}
				mu.Lock()
				events = append(events, string(data))
				mu.Unlock()
			},
			Exit: func(_ string, _ ExitInfo) {
				mu.Lock()
				events = append(events, "EXIT")
				mu.Unlock()
			},
		}, nil, func(string, string, int, int, []string) (Pty, error) { return p, nil })

		if err := m.Start("t", "first", "."); err != nil {
			t.Fatal(err)
		}
		p.input <- []byte("A")
		var want64K strings.Builder
		for i := range 4 {
			s := strings.Repeat(string(rune('b'+i)), 16384)
			p.input <- []byte(s)
			want64K.WriteString(s)
		}
		synctest.Wait()

		mu.Lock()
		if len(events) != 2 || events[0] != "A" || events[1] != want64K.String() {
			t.Fatalf("exact 64KiB flush mismatch: len=%d first=%q secondLen=%d", len(events), events[0], len(events[1]))
		}
		mu.Unlock()

		// Arbitrary binary bytes including NUL and split UTF-8 flush intact strictly before Exit.
		p.input <- []byte{0xff, 0x1b, 0x00, 0xe4}
		p.input <- []byte{0xb8, 0xad}
		close(p.input)
		synctest.Wait()

		mu.Lock()
		got := append([]string(nil), events...)
		mu.Unlock()
		wantTail := string([]byte{0xff, 0x1b, 0x00, 0xe4, 0xb8, 0xad})
		if len(got) != 4 || got[2] != wantTail || got[3] != "EXIT" {
			t.Fatalf("binary tail or exit order mismatch: len=%d tail=%x last=%q", len(got), got[2], got[len(got)-1])
		}
	})
}

func TestZeroValueManagerUsesDefaultCoalescingWindow(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newControlledPty(8)
		close(p.readCanReturn)

		var mu sync.Mutex
		var events []string
		m := &Manager{
			terms: make(map[string]*ptyRef),
			cb: Callbacks{
				Data: func(_, b64 string) {
					raw, err := base64.StdEncoding.DecodeString(b64)
					if err != nil {
						t.Errorf("invalid base64: %v", err)
						return
					}
					mu.Lock()
					events = append(events, string(raw))
					mu.Unlock()
				},
			},
		}
		r := &ptyRef{pty: p, readDone: make(chan struct{})}
		m.terms["t"] = r
		m.readLoop("t", r)

		p.input <- []byte("A")
		p.input <- []byte("B")
		p.input <- []byte("C")
		synctest.Wait()

		mu.Lock()
		atZero := append([]string(nil), events...)
		mu.Unlock()
		if strings.Join(atZero, ",") != "A" {
			t.Fatalf("zero-value Manager at t=0 emitted %v, want [A] (default 12ms coalescing)", atZero)
		}

		time.Sleep(12 * time.Millisecond)
		synctest.Wait()

		mu.Lock()
		atWindow := append([]string(nil), events...)
		mu.Unlock()
		if strings.Join(atWindow, ",") != "A,BC" {
			t.Fatalf("zero-value Manager at t=12ms emitted %v, want [A BC]", atWindow)
		}

		m.CloseAll()
		synctest.Wait()
		if err := r.closeWithError(); err != nil && !errors.Is(err, io.EOF) {
			t.Fatalf("unexpected close error: %v", err)
		}
	})
}
