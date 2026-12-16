package terminal

import (
	"sync"
	"time"
)

const (
	defaultOutputBatchWindow     = 12 * time.Millisecond
	defaultOutputBatchMaxBytes   = 64 * 1024
	defaultOutputBatchMaxPending = 2 * defaultOutputBatchMaxBytes
)

type batchTimer interface {
	Stop() bool
}

type batchClock interface {
	Now() time.Time
	AfterFunc(d time.Duration, fn func()) batchTimer
}

type realBatchClock struct{}

func (realBatchClock) Now() time.Time { return time.Now() }

func (realBatchClock) AfterFunc(d time.Duration, fn func()) batchTimer {
	return time.AfterFunc(d, fn)
}

// outputBatcher coalesces bursts of PTY output into bounded chunks while
// preserving leading-edge responsiveness for idle output, bounded pending
// backpressure, per-batch deadline caps, and strict FIFO delivery order.
type outputBatcher struct {
	window     time.Duration
	maxBytes   int
	maxPending int
	clock      batchClock
	emit       func([]byte)

	mu           sync.Mutex
	cond         *sync.Cond
	buf          []byte
	head         int
	pendingSince time.Time
	hasPending   bool
	lastEmit     time.Time
	hasEmit      bool
	timer        batchTimer
	timerGen     uint64
	due          bool
	flushing     bool
	closed       bool
	discarded    bool
}

func newOutputBatcher(window time.Duration, maxBytes, maxPending int, clock batchClock, emit func([]byte)) *outputBatcher {
	if clock == nil {
		clock = realBatchClock{}
	}
	if maxPending <= 0 {
		if maxBytes > 0 {
			maxPending = 2 * maxBytes
		} else {
			maxPending = defaultOutputBatchMaxPending
		}
	}
	if maxBytes > 0 && maxPending < maxBytes {
		maxPending = maxBytes
	}
	b := &outputBatcher{
		window:     window,
		maxBytes:   maxBytes,
		maxPending: maxPending,
		clock:      clock,
		emit:       emit,
	}
	b.cond = sync.NewCond(&b.mu)
	return b
}

func (b *outputBatcher) Write(p []byte) {
	if len(p) == 0 {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for len(p) > 0 {
		for !b.closed && b.maxPending > 0 && b.pendingLenLocked() >= b.maxPending {
			b.cond.Wait()
		}
		if b.closed {
			return
		}

		take := len(p)
		if b.maxPending > 0 {
			avail := b.maxPending - b.pendingLenLocked()
			if take > avail {
				take = avail
			}
		}

		now := b.clock.Now()
		wasEmpty := b.pendingLenLocked() == 0
		b.appendLocked(p[:take])
		if wasEmpty {
			b.pendingSince = now
			b.hasPending = true
		}
		p = p[take:]

		if b.flushing {
			continue
		}
		if b.readyLocked(now) {
			b.drainLocked()
			continue
		}
		b.scheduleLocked(now)
	}
}

// Close flushes all buffered output synchronously in FIFO order and waits for
// any in-flight emit to finish before returning. If Discard was already called,
// Close only waits for any in-flight emit to complete without flushing.
func (b *outputBatcher) Close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.discarded {
		for b.flushing {
			b.cond.Wait()
		}
		return
	}
	b.closed = true
	b.stopTimerLocked()
	b.due = false
	b.cond.Broadcast()
	for b.flushing {
		b.cond.Wait()
	}
	if b.pendingLenLocked() > 0 {
		b.drainLocked()
	}
}

// Discard stops future delivery, drops all unsent buffered bytes, wakes any
// backpressured Write caller, and waits for an already in-flight emit to return.
func (b *outputBatcher) Discard() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.closed = true
	b.discarded = true
	b.stopTimerLocked()
	b.due = false
	b.resetBufferLocked()
	b.cond.Broadcast()
	for b.flushing {
		b.cond.Wait()
	}
}

func (b *outputBatcher) pendingLenLocked() int {
	return len(b.buf) - b.head
}

func (b *outputBatcher) resetBufferLocked() {
	b.buf = nil
	b.head = 0
	b.hasPending = false
}

func (b *outputBatcher) appendLocked(p []byte) {
	if b.head > 0 && len(b.buf)+len(p) > cap(b.buf) {
		rem := copy(b.buf, b.buf[b.head:])
		b.buf = b.buf[:rem]
		b.head = 0
	}
	b.buf = append(b.buf, p...)
}

func (b *outputBatcher) readyLocked(now time.Time) bool {
	pending := b.pendingLenLocked()
	if pending == 0 || b.discarded {
		return false
	}
	if b.closed || b.window <= 0 || b.due {
		return true
	}
	if b.maxBytes > 0 && pending >= b.maxBytes {
		return true
	}
	if !b.hasEmit {
		return true
	}
	if b.hasPending && now.Sub(b.pendingSince) >= b.window {
		return true
	}
	return now.Sub(b.lastEmit) >= b.window
}

func (b *outputBatcher) scheduleLocked(now time.Time) {
	if b.closed || b.window <= 0 || b.pendingLenLocked() == 0 || b.timer != nil {
		return
	}
	delay := b.window
	if b.hasEmit {
		sinceEmit := b.window - now.Sub(b.lastEmit)
		if sinceEmit < delay {
			delay = sinceEmit
		}
	}
	if b.hasPending {
		sincePending := b.window - now.Sub(b.pendingSince)
		if sincePending < delay {
			delay = sincePending
		}
	}
	if delay < 0 {
		delay = 0
	} else if delay > b.window {
		delay = b.window
	}
	b.timerGen++
	gen := b.timerGen
	b.timer = b.clock.AfterFunc(delay, func() {
		b.onTimer(gen)
	})
}

func (b *outputBatcher) stopTimerLocked() {
	b.timerGen++
	if b.timer != nil {
		b.timer.Stop()
		b.timer = nil
	}
}

func (b *outputBatcher) onTimer(gen uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if gen != b.timerGen || b.closed {
		return
	}
	b.timer = nil
	if b.pendingLenLocked() == 0 {
		return
	}
	b.due = true
	if b.flushing {
		return
	}
	b.drainLocked()
}

func (b *outputBatcher) takeChunkLocked() []byte {
	pending := b.pendingLenLocked()
	if b.maxBytes > 0 && pending > b.maxBytes {
		chunk := make([]byte, b.maxBytes)
		copy(chunk, b.buf[b.head:b.head+b.maxBytes])
		b.head += b.maxBytes
		return chunk
	}
	var chunk []byte
	if b.head == 0 {
		chunk = b.buf
	} else {
		chunk = make([]byte, pending)
		copy(chunk, b.buf[b.head:])
	}
	b.resetBufferLocked()
	return chunk
}

// drainLocked requires b.mu held and !b.flushing. It returns with b.mu held.
func (b *outputBatcher) drainLocked() {
	b.flushing = true
	locked := true
	defer func() {
		if !locked {
			b.mu.Lock()
		}
		b.flushing = false
		b.cond.Broadcast()
	}()

	for {
		if b.discarded || b.pendingLenLocked() == 0 {
			return
		}
		now := b.clock.Now()
		if !b.readyLocked(now) {
			b.scheduleLocked(now)
			return
		}
		b.stopTimerLocked()
		b.due = false
		chunk := b.takeChunkLocked()
		b.cond.Broadcast()

		if b.emit != nil {
			locked = false
			b.mu.Unlock()
			b.emit(chunk)
			b.mu.Lock()
			locked = true
		}

		b.hasEmit = true
		b.lastEmit = b.clock.Now()
	}
}
