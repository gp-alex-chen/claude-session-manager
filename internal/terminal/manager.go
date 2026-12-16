// Package terminal owns ConPTY processes and deliberately has no Wails import.
package terminal

import (
	"context"
	"encoding/base64"
	"errors"
	"maps"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

// ExitInfo describes how a terminal process ended. HasCode is false when the
// process was explicitly killed or its exit code could not be observed.
type ExitInfo struct {
	Code    uint32 `json:"code"`
	HasCode bool   `json:"hasCode"`
	Killed  bool   `json:"killed,omitempty"`
}

type exitWaiter interface {
	WaitExit(ctx context.Context) (ExitInfo, error)
}

const (
	defaultDrainQuiet    = 50 * time.Millisecond
	defaultDrainMax      = 250 * time.Millisecond
	naturalExitWaitGrace = 200 * time.Millisecond
)

// Pty is the small process surface needed by Manager. Tests inject a fake;
// production uses the adapter around conpty.ConPty below.
type Pty interface {
	Read([]byte) (int, error)
	Write([]byte) (int, error)
	Resize(int, int) error
	Close() error
}

// StartFunc creates one PTY. The manager holds lifecycleMu while invoking it,
// so starts, kills, and shutdown cannot race each other.
type StartFunc func(cmdLine, dir string, cols, rows int, env []string) (Pty, error)

type ptyRef struct {
	mu              sync.Mutex
	opMu            sync.Mutex // Write/Resize/Close are mutually exclusive at the call site.
	pty             Pty
	dir             string
	closed          bool
	resourceClose   func()
	closeErr        error
	inputRevision   uint64 // protected by opMu, includes manual and file-task input.
	waitCancel      context.CancelFunc
	waitDone        chan struct{}
	readDone        chan struct{}
	lastReadAt      time.Time
	exitRecorded    bool
	exitInfo        ExitInfo
	batcher         *outputBatcher
	outputDiscarded bool
}

func (r *ptyRef) attachBatcher(b *outputBatcher) *outputBatcher {
	r.mu.Lock()
	if r.batcher == nil {
		r.batcher = b
	}
	chosen := r.batcher
	discarded := r.outputDiscarded
	r.mu.Unlock()
	if discarded && chosen != nil {
		chosen.Discard()
	}
	return chosen
}

func (r *ptyRef) discardOutput() {
	r.mu.Lock()
	r.outputDiscarded = true
	b := r.batcher
	r.mu.Unlock()
	if b != nil {
		b.Discard()
	}
}

func (r *ptyRef) Close() {
	_ = r.closeWithError()
}

func (r *ptyRef) closeWithError() error {
	// Cancel any natural-exit waiter before taking opMu so explicit teardown
	// never waits behind an in-flight output drain.
	r.mu.Lock()
	cancel := r.waitCancel
	r.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	r.opMu.Lock()
	defer r.opMu.Unlock()
	r.mu.Lock()
	if r.closed || r.pty == nil {
		err := r.closeErr
		r.mu.Unlock()
		return err
	}
	r.closed = true
	p := r.pty
	cleanup := r.resourceClose
	r.mu.Unlock()
	err := p.Close()
	if cleanup != nil {
		cleanup()
	}
	r.mu.Lock()
	r.closeErr = err
	r.mu.Unlock()
	return err
}

func (r *ptyRef) noteRead() {
	r.mu.Lock()
	r.lastReadAt = time.Now()
	r.mu.Unlock()
}

func (r *ptyRef) lastReadTime() time.Time {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.lastReadAt
}

func (r *ptyRef) recordNaturalExit(info ExitInfo) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || r.exitRecorded {
		return false
	}
	r.exitInfo = info
	r.exitRecorded = true
	return true
}

func (r *ptyRef) naturalExitInfo() ExitInfo {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.exitInfo
}

func (r *ptyRef) Closed() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.closed
}

// Alive reports whether the child process has neither exited nor been closed.
// During post-exit output draining, Alive is false while Closed remains false
// so readLoop can finish draining trailing output without keeping the terminal
// in live liveness checks or restore snapshots.
func (r *ptyRef) Alive() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return !r.closed && !r.exitRecorded
}

func (r *ptyRef) Write(p []byte) (int, error) {
	r.opMu.Lock()
	defer r.opMu.Unlock()
	r.mu.Lock()
	pty, alive := r.pty, !r.closed && !r.exitRecorded
	r.mu.Unlock()
	if pty == nil || !alive {
		return 0, nil
	}
	r.inputRevision++
	return pty.Write(p)
}

func (r *ptyRef) Resize(cols, rows int) error {
	r.opMu.Lock()
	defer r.opMu.Unlock()
	r.mu.Lock()
	pty, alive := r.pty, !r.closed && !r.exitRecorded
	r.mu.Unlock()
	if pty == nil || !alive {
		return nil
	}
	return pty.Resize(cols, rows)
}

// Read intentionally does not take opMu. It is the one long-lived reader and
// must remain interruptible by Close; only short Write/Resize calls are kept
// mutually exclusive with Close.
func (r *ptyRef) Read(buf []byte) (int, error) {
	r.mu.Lock()
	pty, closed := r.pty, r.closed
	r.mu.Unlock()
	if pty == nil || closed {
		return 0, errors.New("pty closed")
	}
	return pty.Read(buf)
}

type Callbacks struct {
	Data func(string, string)
	Exit func(string, ExitInfo)
}

type Manager struct {
	lifecycleMu           sync.Mutex // Start/Kill/CloseAll/identity binding are serialized by this lock.
	mu                    sync.Mutex // protects terms, dimensions, callbacks, and hooks.
	terms                 map[string]*ptyRef
	persistIDByToken      map[string]string
	cols, rows            int
	cb                    Callbacks
	start                 StartFunc
	persist               func([]string) error
	persistErr            func(error)
	persistDirty          bool // protected by mu; a failed snapshot needs a retry.
	persistRetryIDs       []string
	exitSnapshot          bool // an empty manager must not replace a previously captured exit snapshot.
	drainQuiet            time.Duration
	drainMax              time.Duration
	outputBatchWindow     time.Duration
	outputBatchMaxBytes   int
	outputBatchMaxPending int
	outputBatchDisabled   bool
	outputClock           batchClock
}

func NewManager(cb Callbacks, persist func([]string) error) *Manager {
	return NewManagerWithStart(cb, persist, productionStart)
}

func NewManagerWithStart(cb Callbacks, persist func([]string) error, start StartFunc) *Manager {
	if start == nil {
		start = productionStart
	}
	return &Manager{
		terms:                 make(map[string]*ptyRef),
		persistIDByToken:      make(map[string]string),
		cols:                  120,
		rows:                  32,
		cb:                    cb,
		start:                 start,
		persist:               persist,
		drainQuiet:            defaultDrainQuiet,
		drainMax:              defaultDrainMax,
		outputBatchWindow:     defaultOutputBatchWindow,
		outputBatchMaxBytes:   defaultOutputBatchMaxBytes,
		outputBatchMaxPending: defaultOutputBatchMaxPending,
		outputClock:           realBatchClock{},
	}
}

func (m *Manager) SetPersistErrorHandler(fn func(error)) {
	m.mu.Lock()
	m.persistErr = fn
	m.mu.Unlock()
}

func (m *Manager) reportPersist(err error) {
	if err == nil {
		return
	}
	m.mu.Lock()
	hook := m.persistErr
	m.mu.Unlock()
	if hook != nil {
		hook(err)
	}
}

func (m *Manager) persistSnapshot(ids []string) error {
	if m.persist == nil {
		return nil
	}
	return m.persist(append([]string(nil), ids...))
}

func (m *Manager) persistAndReport(ids []string) error {
	err := m.persistSnapshot(ids)
	m.recordPersistence(ids, err)
	m.reportPersist(err)
	return err
}

func (m *Manager) recordPersistence(ids []string, err error) {
	m.mu.Lock()
	m.persistDirty = err != nil
	if err != nil {
		m.persistRetryIDs = append([]string(nil), ids...)
	} else {
		m.persistRetryIDs = nil
	}
	m.mu.Unlock()
}

// retryPersistenceLocked retries the last desired snapshot. The caller must
// hold lifecycleMu; persistence itself is kept outside m.mu because it may do
// filesystem I/O.
func (m *Manager) retryPersistenceLocked() error {
	m.mu.Lock()
	if !m.persistDirty {
		m.mu.Unlock()
		return nil
	}
	ids := append([]string(nil), m.persistRetryIDs...)
	m.mu.Unlock()
	return m.persistAndReport(ids)
}

func (m *Manager) persistWithRetry(ids []string) error {
	err := m.persistAndReport(ids)
	if err != nil {
		// Lifecycle teardown has no later callback that can guarantee a retry;
		// make one immediate attempt while retaining the failed snapshot if it
		// also fails.
		m.retryPersistenceLocked()
	}
	return err
}

// RetryPersistence retries the most recent snapshot that failed to reach
// disk. It is safe to call even when there is no pending failure.
func (m *Manager) RetryPersistence() error {
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	return m.retryPersistenceLocked()
}

func (m *Manager) SetCallbacks(cb Callbacks) {
	m.mu.Lock()
	m.cb = cb
	m.mu.Unlock()
}

func (m *Manager) callbacks() Callbacks {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cb
}

func (m *Manager) SetDimensions(cols, rows int) {
	if cols <= 0 || rows <= 0 {
		return
	}
	m.mu.Lock()
	m.cols, m.rows = cols, rows
	m.mu.Unlock()
}

func (m *Manager) IsRunning(token string) bool {
	m.mu.Lock()
	r := m.terms[token]
	m.mu.Unlock()
	return r != nil && r.Alive()
}

// Dir returns the working directory of a currently alive terminal runtime.
func (m *Manager) Dir(token string) (string, bool) {
	m.mu.Lock()
	r := m.terms[token]
	m.mu.Unlock()
	if r == nil || !r.Alive() {
		return "", false
	}
	return r.dir, true
}

func (m *Manager) OpenIDs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.openIDsLocked()
}

func mergeIDs(left, right []string) []string {
	seen := make(map[string]struct{}, len(left)+len(right))
	ids := make([]string, 0, len(left)+len(right))
	for _, id := range append(append([]string(nil), left...), right...) {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func (m *Manager) openIDsLocked() []string {
	return m.openIDsWithBindingsLocked(m.persistIDByToken)
}

func (m *Manager) openIDsWithBindingsLocked(bindings map[string]string) []string {
	ids := make([]string, 0, len(m.terms))
	seen := make(map[string]struct{}, len(m.terms))
	for token, r := range m.terms {
		if token == "" || r == nil || !r.Alive() {
			continue
		}
		id, bound := bindings[token]
		if bound && id == "" {
			continue
		}
		if !bound {
			if strings.HasPrefix(token, "new-") {
				continue
			}
			id = token
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// UnbindIdentity explicitly suppresses persistence, even if the runtime token
// itself was a saved identity. Only the lifecycle owner interprets that token.
func (m *Manager) UnbindIdentity(token string) error {
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	return m.unbindIdentityLocked(token)
}

func (m *Manager) unbindIdentityLocked(token string) error {
	m.mu.Lock()
	r := m.terms[token]
	if r == nil || !r.Alive() {
		m.mu.Unlock()
		return nil
	}
	id, bound := m.persistIDByToken[token]
	if bound && id == "" && !m.persistDirty {
		m.mu.Unlock()
		return nil
	}
	m.persistIDByToken[token] = ""
	ids := m.openIDsLocked()
	m.mu.Unlock()
	return m.persistAndReport(ids)
}

func (m *Manager) IsSession(token, key string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	id, bound := m.persistIDByToken[token]
	if !bound {
		id = token
	}
	return id == key
}

// BindIdentity associates a live runtime with an opaque, caller-validated
// canonical identity. It never changes the PTY or runtime event token.
// replace permits switching an existing binding; an empty identity is
// reserved for UnbindIdentity.
func (m *Manager) BindIdentity(token, sessionID string, replace bool) error {
	if token == "" || sessionID == "" {
		return errors.New("runtime token and canonical identity are required")
	}
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	return m.bindIdentityLocked(token, sessionID, replace)
}

func (m *Manager) bindIdentityLocked(token, sessionID string, replace bool) error {
	m.mu.Lock()
	r, ok := m.terms[token]
	if !ok || r == nil || !r.Alive() {
		m.mu.Unlock()
		return errors.New("temporary session is not running")
	}
	if existing := m.persistIDByToken[token]; existing != "" {
		if existing != sessionID && !replace {
			m.mu.Unlock()
			return errors.New("temporary session already has a different adopted ID")
		}
		if existing == sessionID && !m.persistDirty {
			m.mu.Unlock()
			return nil
		}
		if existing == sessionID {
			ids := m.openIDsLocked()
			m.mu.Unlock()
			return m.persistAndReport(ids)
		}
	}
	for otherToken, other := range m.terms {
		if otherToken == token || other == nil || !other.Alive() {
			continue
		}
		otherID, bound := m.persistIDByToken[otherToken]
		if bound && otherID == "" {
			continue
		}
		if !bound {
			otherID = otherToken
		}
		if otherID == sessionID {
			m.mu.Unlock()
			return errors.New("adopted session ID is already in use")
		}
	}
	if m.persistIDByToken == nil {
		m.persistIDByToken = make(map[string]string)
	}
	m.persistIDByToken[token] = sessionID
	ids := m.openIDsLocked()
	m.mu.Unlock()

	// Keep the in-memory adoption if disk I/O fails. The error is returned so
	// the frontend can retry the idempotent adoption before the process exits.
	return m.persistAndReport(ids)
}

func (m *Manager) Write(token string, raw []byte) {
	m.mu.Lock()
	r := m.terms[token]
	m.mu.Unlock()
	if r != nil {
		_, _ = r.Write(raw)
	}
}

func (m *Manager) Resize(token string, cols, rows int) {
	m.SetDimensions(cols, rows)
	m.mu.Lock()
	r := m.terms[token]
	m.mu.Unlock()
	if r != nil {
		_ = r.Resize(cols, rows)
	}
}

func (m *Manager) Kill(token string) {
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	// Continue the requested lifecycle operation; its final snapshot below
	// supersedes this retry if it succeeds.
	m.retryPersistenceLocked()
	m.mu.Lock()
	r, ok := m.terms[token]
	var ids []string
	if ok {
		delete(m.terms, token)
		delete(m.persistIDByToken, token)
		ids = m.openIDsLocked()
	}
	m.mu.Unlock()
	if !ok {
		return
	}
	if r != nil {
		r.discardOutput()
		r.Close()
	}
	m.persistWithRetry(ids)
	if r == nil {
		return
	}
	if cb := m.callbacks(); cb.Exit != nil {
		cb.Exit(token, ExitInfo{Killed: true})
	}
}

func (m *Manager) CloseAll() {
	_ = m.CloseAllWithOptions(CloseAllOptions{})
}

// CloseAllOptions describes the final restore snapshot. The application
// validates identities before supplying them. ExtraBindings override live
// bindings only for the snapshot; an empty value suppresses persistence.
type CloseAllOptions struct {
	Pending       []string          // independent restore intentions
	Forget        []string          // cancelled temporary tokens (remove binding)
	ExtraBindings map[string]string // token -> opaque identity
	SaveFirst     bool
	// CaptureExtra requires SaveFirst. It runs under lifecycleMu, outside
	// mu; it must not reenter Manager. Captured bindings override static
	// extras. finish receives the save outcome exactly once, before PTY
	// cleanup, and releases the caller's identity lock.
	CaptureExtra func() (map[string]string, func(bool))
}

// CloseAllWithOptions atomically merges restore identities, closes all PTYs
// and persists the snapshot. SaveFirst keeps live terminals and bindings
// intact when the final save fails.
func (m *Manager) CloseAllWithOptions(options CloseAllOptions) error {
	if options.CaptureExtra != nil && !options.SaveFirst {
		return errors.New("exit identity capture requires save before close")
	}
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	hasPending := false
	for _, id := range options.Pending {
		if id != "" {
			hasPending = true
			break
		}
	}
	m.mu.Lock()
	terms := m.terms
	hasSnapshotWork := len(terms) > 0 || (!m.exitSnapshot && (hasPending || len(options.Forget) > 0))
	m.mu.Unlock()
	if !hasSnapshotWork {
		return m.retryPersistenceLocked()
	}
	var captured map[string]string
	var finishCapture func(bool)
	if options.CaptureExtra != nil {
		captured, finishCapture = options.CaptureExtra()
	}
	m.mu.Lock()
	ids := m.exitIDsLocked(options.Pending, options.Forget, options.ExtraBindings, captured)
	m.mu.Unlock()
	if options.SaveFirst {
		err := m.saveBeforeClose(ids)
		if finishCapture != nil {
			finishCapture(err == nil)
		}
		if err != nil {
			return err
		}
	}
	m.mu.Lock()
	m.terms = make(map[string]*ptyRef)
	m.persistIDByToken = make(map[string]string)
	m.exitSnapshot = true
	m.mu.Unlock()
	for _, r := range terms {
		if r != nil {
			r.discardOutput()
			r.Close()
		}
	}
	if options.SaveFirst {
		return nil
	}
	if err := m.persistAndReport(ids); err == nil {
		return nil
	}
	return m.retryPersistenceLocked()
}

func (m *Manager) exitIDsLocked(pending, forget []string, extra, captured map[string]string) []string {
	bindings := maps.Clone(m.persistIDByToken)
	if bindings == nil {
		bindings = make(map[string]string)
	}
	maps.Copy(bindings, extra)
	maps.Copy(bindings, captured)
	for _, token := range forget {
		delete(bindings, token)
	}
	return mergeIDs(m.openIDsWithBindingsLocked(bindings), pending)
}

func (m *Manager) saveBeforeClose(ids []string) error {
	var err error
	for range 2 {
		err = m.persistSnapshot(ids)
		if err == nil {
			m.recordPersistence(nil, nil)
			return nil
		}
		m.reportPersist(err)
	}
	// These exit-only IDs were never committed. Leave the live bindings and
	// any pending retry for a real live-state write intact.
	return err
}

func (m *Manager) Start(token, cmdLine, dir string) error {
	return m.StartWithOptions(token, cmdLine, dir, nil, nil)
}

// StartWithOptions transfers cleanup ownership only when the PTY starts.
// The caller closes its resource on failure; all successful teardown paths
// use ptyRef.Close, including reader exit, replacement, Kill and shutdown.
func (m *Manager) StartWithOptions(token, cmdLine, dir string, overrides []string, cleanup func()) error {
	return m.startWithOptions(token, cmdLine, dir, overrides, cleanup, false)
}

// StartUnboundWithOptions prevents even a canonical runtime token from reaching
// disk. Its lifecycle owner may separately confirm an exit-time native reference.
func (m *Manager) StartUnboundWithOptions(token, cmdLine, dir string, overrides []string, cleanup func()) error {
	return m.startWithOptions(token, cmdLine, dir, overrides, cleanup, true)
}

func (m *Manager) startWithOptions(token, cmdLine, dir string, overrides []string, cleanup func(), unbound bool) error {
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	m.retryPersistenceLocked()

	m.mu.Lock()
	cols, rows := m.cols, m.rows
	old := m.terms[token]
	start := m.start
	m.mu.Unlock()
	env, err := terminalEnvironment(os.Environ(), overrides)
	if err != nil {
		return err
	}
	// Create first: if startup fails, old remains the current live instance.
	pty, err := start(cmdLine, dir, cols, rows, env)
	if err != nil {
		return err
	}
	r := &ptyRef{
		pty:           pty,
		dir:           dir,
		resourceClose: cleanup,
		readDone:      make(chan struct{}),
		batcher:       m.newOutputBatcher(token),
	}
	var waiter exitWaiter
	var waitCtx context.Context
	if w, ok := pty.(exitWaiter); ok {
		waiter = w
		waitCtx, r.waitCancel = context.WithCancel(context.Background())
		r.waitDone = make(chan struct{})
	}
	m.mu.Lock()
	m.terms[token] = r
	m.exitSnapshot = false
	if unbound {
		m.persistIDByToken[token] = ""
	} else if old == nil {
		delete(m.persistIDByToken, token)
	}
	ids := m.openIDsLocked()
	m.mu.Unlock()
	if old != nil {
		old.discardOutput()
		old.Close()
	}
	// Persistence is auxiliary state. A disk error must not tear down the
	// successfully-created PTY (especially after an old instance was replaced).
	m.persistAndReport(ids)
	if waiter != nil {
		m.waitLoop(r, waiter, waitCtx)
	}
	m.readLoop(token, r)
	return nil
}

func terminalEnvironment(inherited, overrides []string) ([]string, error) {
	replacements := map[string]string{"TERM": "TERM=xterm-256color"}
	for _, entry := range overrides {
		name, value, ok := strings.Cut(entry, "=")
		if !ok || name == "" || strings.ContainsAny(name, "\x00\r\n") || strings.ContainsRune(value, 0) {
			return nil, errors.New("invalid terminal environment override")
		}
		replacements[strings.ToUpper(name)] = entry
	}
	out := make([]string, 0, len(inherited)+len(replacements))
	for _, entry := range inherited {
		name, _, _ := strings.Cut(entry, "=")
		if key := strings.ToUpper(name); key != "NO_COLOR" {
			if _, replaced := replacements[key]; !replaced {
				out = append(out, entry)
			}
		}
	}
	keys := make([]string, 0, len(replacements))
	for key := range replacements {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		out = append(out, replacements[key])
	}
	return out, nil
}

func (m *Manager) waitLoop(r *ptyRef, waiter exitWaiter, waitCtx context.Context) {
	go func() {
		defer close(r.waitDone)
		info, err := waiter.WaitExit(waitCtx)
		if err != nil {
			if waitCtx.Err() != nil {
				return
			}
			// Observation failed unexpectedly; fail closed with an unknown
			// exit code so the PTY cannot stay open without exit tracking.
			info = ExitInfo{}
		}
		if !r.recordNaturalExit(info) {
			return
		}
		m.drainBeforeClose(waitCtx, r)
		if waitCtx.Err() != nil {
			return
		}
		r.Close()
	}()
}

func (m *Manager) drainBeforeClose(ctx context.Context, r *ptyRef) {
	quiet := m.drainQuiet
	maxWait := m.drainMax
	if quiet <= 0 {
		quiet = defaultDrainQuiet
	}
	if maxWait < quiet {
		maxWait = quiet
	}
	exitedAt := time.Now()
	deadline := exitedAt.Add(maxWait)
	for {
		select {
		case <-r.readDone:
			return
		case <-ctx.Done():
			return
		default:
		}
		now := time.Now()
		if !now.Before(deadline) {
			return
		}
		quietSince := exitedAt
		if lastRead := r.lastReadTime(); lastRead.After(quietSince) {
			quietSince = lastRead
		}
		remaining := quiet - now.Sub(quietSince)
		if remaining <= 0 {
			return
		}
		if untilDeadline := deadline.Sub(now); remaining > untilDeadline {
			remaining = untilDeadline
		}
		timer := time.NewTimer(remaining)
		select {
		case <-r.readDone:
			timer.Stop()
			return
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func (m *Manager) newOutputBatcher(token string) *outputBatcher {
	window := m.outputBatchWindow
	if m.outputBatchDisabled {
		window = 0
	} else if window <= 0 {
		window = defaultOutputBatchWindow
	}
	maxBytes := m.outputBatchMaxBytes
	if maxBytes <= 0 {
		maxBytes = defaultOutputBatchMaxBytes
	}
	maxPending := m.outputBatchMaxPending
	if maxPending <= 0 {
		maxPending = 2 * maxBytes
	}
	return newOutputBatcher(window, maxBytes, maxPending, m.outputClock, func(chunk []byte) {
		if cb := m.callbacks(); cb.Data != nil {
			cb.Data(token, base64.StdEncoding.EncodeToString(chunk))
		}
	})
}

func (m *Manager) readLoop(token string, r *ptyRef) {
	batcher := r.attachBatcher(m.newOutputBatcher(token))
	go func() {
		buf := make([]byte, 16384)
		for {
			n, err := r.Read(buf)
			if n > 0 {
				r.noteRead()
				batcher.Write(buf[:n])
			}
			if err != nil {
				break
			}
		}
		batcher.Close()
		if r.readDone != nil {
			close(r.readDone)
		}
		m.finishRead(token, r)
	}()
}

// finishRead is the synchronous reader teardown path. Identity is checked
// while holding m.mu so an old reader can never remove a replacement.
func (m *Manager) finishRead(token string, r *ptyRef) {
	if r.waitDone != nil && r.Alive() {
		timer := time.NewTimer(naturalExitWaitGrace)
		select {
		case <-r.waitDone:
		case <-timer.C:
		}
		timer.Stop()
	}
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	m.retryPersistenceLocked()
	r.Close()
	m.mu.Lock()
	current := m.terms[token] == r
	var ids []string
	if current {
		delete(m.terms, token)
		delete(m.persistIDByToken, token)
		ids = m.openIDsLocked()
	}
	m.mu.Unlock()
	if !current {
		return
	}
	m.persistWithRetry(ids)
	if cb := m.callbacks(); cb.Exit != nil {
		cb.Exit(token, r.naturalExitInfo())
	}
}

func DecodeInput(b64 string) ([]byte, error) {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, errors.New("invalid terminal input")
	}
	return raw, nil
}

// IdentityTicket pins one exact terminal instance, independently of input edits.
// It contains no provider identity or authorization policy.
type IdentityTicket struct {
	manager *Manager
	token   string
	runtime *ptyRef
}

func (m *Manager) CaptureIdentity(token string) (IdentityTicket, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.terms[token]
	if r == nil || !r.Alive() {
		return IdentityTicket{}, false
	}
	return IdentityTicket{manager: m, token: token, runtime: r}, true
}

func (m *Manager) IdentityCurrent(ticket IdentityTicket) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return ticket.manager == m && ticket.runtime != nil && m.terms[ticket.token] == ticket.runtime && ticket.runtime.Alive()
}

// IdentityBound requires an explicit, successfully persisted binding. The
// canonical runtime-token fallback is not confirmation, nor is a dirty save.
func (m *Manager) IdentityBound(ticket IdentityTicket, key string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	id, explicit := m.persistIDByToken[ticket.token]
	return ticket.manager == m && ticket.runtime != nil && m.terms[ticket.token] == ticket.runtime && ticket.runtime.Alive() && explicit && id == key && !m.persistDirty
}

// ChangeIdentity orders terminal replacement/close before a provider's narrow
// identity guard. guard must not reenter Manager; its release runs after the
// conditional binding and persistence. Empty key explicitly suppresses restore.
func (m *Manager) ChangeIdentity(ticket IdentityTicket, key string, replace bool, guard func() (func(), bool)) (bool, error) {
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	if !m.IdentityCurrent(ticket) {
		return false, nil
	}
	if guard != nil {
		release, valid := guard()
		if release != nil {
			defer release()
		}
		if !valid {
			return false, nil
		}
	}
	if key == "" {
		return true, m.unbindIdentityLocked(ticket.token)
	}
	err := m.bindIdentityLocked(ticket.token, key, replace)
	if err != nil {
		m.mu.Lock()
		id, explicit := m.persistIDByToken[ticket.token]
		m.mu.Unlock()
		// A failed persist keeps its desired binding for retry. A conflict that
		// never adopted this key must not leave a different old identity restorable.
		if !explicit || id != key {
			err = errors.Join(err, m.unbindIdentityLocked(ticket.token))
		}
	}
	return true, err
}
