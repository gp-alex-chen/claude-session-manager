package app

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
)

// One query per source and lifecycle may outlive cancellation. A retry joins
// that owner instead of spawning another blocked source/adapter goroutine.
type identityQueryRun[T any] struct {
	done    chan struct{}
	ctx     context.Context
	value   T
	err     error
	aborted bool
}
type identityQuerySlot[T any] struct {
	mu      sync.Mutex
	current *identityQueryRun[T]
}

func identityQuery[T any](ctx context.Context, slot *identityQuerySlot[T], query func(context.Context) (T, error)) (T, error) {
	for {
		if ctx.Err() != nil {
			var zero T
			return zero, ctx.Err()
		}
		slot.mu.Lock()
		run := slot.current
		owned := run == nil
		if run == nil {
			run = &identityQueryRun[T]{done: make(chan struct{}), ctx: ctx}
			slot.current = run
			go func() { run.value, run.err = query(run.ctx); run.aborted = run.ctx.Err() != nil; close(run.done) }()
		}
		slot.mu.Unlock()
		select {
		case <-run.done:
			slot.mu.Lock()
			if slot.current == run {
				slot.current = nil
			}
			slot.mu.Unlock()
			if !owned || run.aborted {
				continue
			}
			return run.value, run.err
		case <-ctx.Done():
			var zero T
			return zero, ctx.Err()
		}
	}
}

type identityBinding struct {
	ticket      terminal.IdentityTicket
	observation provider.RestorationIdentity
	key         string
}
type claudeReviewIdentity struct {
	record state.ReviewSession
	ticket terminal.IdentityTicket
}
type identityReconcileState struct {
	generation  uint64
	wake        chan struct{}
	gate        chan struct{}
	mu          sync.Mutex
	claude      map[string]claudeReviewIdentity
	bound       map[string]identityBinding
	retryNative bool
	cancel      context.CancelFunc
	forcing     bool
	codexQuery  identityQuerySlot[[]string]
	claudeQuery identityQuerySlot[[]provider.Session]
}
type identityReconciler struct {
	mu      sync.Mutex
	current *identityReconcileState
}

func newIdentityReconcileState(generation uint64) *identityReconcileState {
	return &identityReconcileState{generation: generation, wake: make(chan struct{}, 1), gate: make(chan struct{}, 1), claude: map[string]claudeReviewIdentity{}, bound: map[string]identityBinding{}}
}
func (r *identityReconciler) reset(generation uint64) *identityReconcileState {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.current = newIdentityReconcileState(generation)
	return r.current
}
func (r *identityReconciler) state(generation uint64) *identityReconcileState {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.current == nil || generation > r.current.generation {
		r.current = newIdentityReconcileState(generation)
	}
	return r.current
}
func (r *identityReconciler) signal() {
	r.mu.Lock()
	s := r.current
	r.mu.Unlock()
	if s != nil {
		select {
		case s.wake <- struct{}{}:
		default:
		}
	}
}
func (a *App) identityState() *identityReconcileState {
	a.lifecycle.mu.Lock()
	generation := a.lifecycle.id
	a.lifecycle.mu.Unlock()
	return a.identities.state(generation)
}
func (a *App) identityCurrent(s *identityReconcileState, force bool) bool {
	a.lifecycle.mu.Lock()
	defer a.lifecycle.mu.Unlock()
	return a.lifecycle.id == s.generation && (force || !a.lifecycle.stopping) && (s.generation == 0 || a.lifecycle.ctx != nil)
}

// Successful launches carry their exact review record into the pending set.
// Ordinary status delivery never reads reviews.json to rediscover this work.
func (a *App) trackClaudeReview(record state.ReviewSession) {
	if record.Provider != "claude" || a.terms == nil {
		return
	}
	ticket, ok := a.terms.CaptureIdentity(record.RuntimeToken)
	if !ok {
		return
	}
	s := a.identityState()
	s.mu.Lock()
	s.claude[record.RuntimeToken] = claudeReviewIdentity{record, ticket}
	s.mu.Unlock()
	a.identities.signal()
}
func (a *App) initializeReviewIdentities(s *identityReconcileState) {
	doc, err := a.store.Reviews()
	if err != nil {
		a.log("初始化审核身份确认失败: " + err.Error())
		return
	}
	a.launch.mu.Lock()
	defer a.launch.mu.Unlock()
	if !a.identityCurrent(s, false) {
		return
	}
	for _, record := range doc.Sessions {
		if record.Provider != "claude" || a.terms == nil {
			continue
		}
		ticket, ok := a.terms.CaptureIdentity(record.RuntimeToken)
		if !ok || a.terms.IdentityBound(ticket, record.ChildID) {
			continue
		}
		s.mu.Lock()
		s.claude[record.RuntimeToken] = claudeReviewIdentity{record, ticket}
		s.mu.Unlock()
	}
}

func (a *App) collectProviderStatuses(ctx context.Context) ([]agent.AgentInfo, []provider.ID) {
	list, succeeded, warnings := a.providers.QueryStatusSnapshots(ctx)
	for _, warning := range warnings {
		a.log(warning.Error())
	}
	if list == nil {
		list = []agent.AgentInfo{}
	}
	return list, succeeded
}
func (a *App) statusSnapshot(ctx context.Context) ([]agent.AgentInfo, []provider.ID) {
	list, succeeded := a.collectProviderStatuses(ctx)
	s := a.identityState()
	source, _ := a.codexIdentitySources()
	observed := map[string]provider.RestorationIdentity{}
	if source != nil {
		for _, identity := range source.RestorationIdentities() {
			observed[identity.RuntimeToken] = identity
		}
	}
	pending := false
	for i := range list {
		info := &list[i]
		if info.Provider != string(provider.Codex) {
			continue
		}
		info.Restorable = false
		if !isCodexRuntimeToken(info.RuntimeToken) || !isCodexSessionKey(info.SessionID) || a.terms == nil {
			continue
		}
		identity, ok := observed[info.RuntimeToken]
		if !ok || "codex:"+identity.SessionID != info.SessionID {
			continue
		}
		ticket, running := a.terms.CaptureIdentity(info.RuntimeToken)
		if !running {
			continue
		}
		s.mu.Lock()
		binding, bound := s.bound[info.RuntimeToken]
		s.mu.Unlock()
		info.Restorable = bound && binding.ticket == ticket && binding.observation == identity && binding.key == info.SessionID && a.terms.IdentityBound(ticket, info.SessionID)
		pending = pending || !info.Restorable
	}
	if pending {
		a.identities.signal()
	}
	return list, succeeded
}
func (a *App) codexIdentitySources() (provider.RestorationIdentitySource, provider.RestorableSource) {
	p, err := a.providers.Lookup(provider.Codex)
	if err != nil {
		return nil, nil
	}
	identity, _ := p.(provider.RestorationIdentitySource)
	restorable, _ := p.(provider.RestorableSource)
	return identity, restorable
}

type codexIdentityCandidate struct {
	identity provider.RestorationIdentity
	ticket   terminal.IdentityTicket
	key      string
}

func (a *App) pendingCodexIdentities(s *identityReconcileState, force bool) ([]codexIdentityCandidate, provider.RestorationIdentitySource, provider.RestorableSource) {
	source, restorable := a.codexIdentitySources()
	if source == nil || restorable == nil || a.terms == nil {
		return nil, source, restorable
	}
	candidates := []codexIdentityCandidate{}
	live := map[string]bool{}
	for _, identity := range source.RestorationIdentities() {
		if !isCodexRuntimeToken(identity.RuntimeToken) || !provider.ValidUUID(identity.SessionID) {
			continue
		}
		ticket, running := a.terms.CaptureIdentity(identity.RuntimeToken)
		if !running {
			continue
		}
		live[identity.RuntimeToken] = true
		key := "codex:" + identity.SessionID
		s.mu.Lock()
		binding, bound := s.bound[identity.RuntimeToken]
		retryNative := s.retryNative
		s.mu.Unlock()
		if !force && !retryNative && bound && binding.ticket == ticket && binding.observation == identity && binding.key == key && a.terms.IdentityBound(ticket, key) {
			continue
		}
		candidates = append(candidates, codexIdentityCandidate{identity, ticket, key})
	}
	s.mu.Lock()
	if len(live) == 0 {
		s.retryNative = false
	}
	for token := range s.bound {
		if !live[token] {
			delete(s.bound, token)
		}
	}
	s.mu.Unlock()
	return candidates, source, restorable
}
func (a *App) pendingClaudeIdentities(s *identityReconcileState) []claudeReviewIdentity {
	s.mu.Lock()
	defer s.mu.Unlock()
	candidates := []claudeReviewIdentity{}
	for token, candidate := range s.claude {
		if a.terms == nil || !a.terms.IdentityCurrent(candidate.ticket) {
			delete(s.claude, token)
			continue
		}
		candidates = append(candidates, candidate)
	}
	return candidates
}
func (a *App) queryClaudeIdentities(ctx context.Context, s *identityReconcileState, candidates []claudeReviewIdentity) []claudeReviewIdentity {
	if len(candidates) == 0 {
		return nil
	}
	p, err := a.providers.Lookup(provider.Claude)
	if err != nil {
		return nil
	}
	source, ok := p.(provider.HistoryProvider)
	if !ok {
		return nil
	}
	list, err := identityQuery(ctx, &s.claudeQuery, func(queryCtx context.Context) ([]provider.Session, error) { return source.ListSessions(queryCtx) })
	if err != nil {
		a.log("确认 Claude 审核保存失败: " + err.Error())
		return nil
	}
	confirmed := []claudeReviewIdentity{}
	for _, candidate := range candidates {
		for _, item := range list {
			key, _ := provider.EncodeKey(item.Ref)
			if item.Ref.Provider == provider.Claude && key == candidate.record.ChildID && strings.EqualFold(filepath.Clean(item.Dir), filepath.Clean(candidate.record.Dir)) {
				confirmed = append(confirmed, candidate)
				break
			}
		}
	}
	return confirmed
}
func (a *App) reconcileRestorableIdentities(ctx context.Context, force bool) {
	a.reconcileIdentities(ctx, a.identityState(), force)
}
func (a *App) reconcileIdentities(ctx context.Context, s *identityReconcileState, force bool) bool {
	parentCtx := ctx
	timeout := 3 * time.Second
	if force {
		timeout = 6 * time.Second
		s.mu.Lock()
		cancel := s.cancel
		forcing := s.forcing
		s.mu.Unlock()
		if cancel != nil && !forcing {
			cancel()
		}
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	select {
	case s.gate <- struct{}{}:
		defer func() { <-s.gate }()
	case <-ctx.Done():
		return false
	}
	s.mu.Lock()
	s.cancel = cancel
	s.forcing = force
	s.mu.Unlock()
	defer func() { s.mu.Lock(); s.cancel = nil; s.forcing = false; s.mu.Unlock() }()
	if !a.identityCurrent(s, force) || ctx.Err() != nil {
		return false
	}
	candidates, source, restorable := a.pendingCodexIdentities(s, force)
	claude := a.pendingClaudeIdentities(s)
	type nativeConfirmation struct {
		ids []string
		err error
	}
	nativeResult := make(chan nativeConfirmation, 1)
	if len(candidates) > 0 {
		go func() {
			ids, err := identityQuery(ctx, &s.codexQuery, func(queryCtx context.Context) ([]string, error) {
				return restorable.RestorableSessions(queryCtx, force)
			})
			nativeResult <- nativeConfirmation{ids, err}
		}()
	} else {
		nativeResult <- nativeConfirmation{}
	}
	confirmedClaude := a.queryClaudeIdentities(ctx, s, claude)
	native := <-nativeResult
	queryErr := native.err
	confirmed := map[string]bool{}
	for _, id := range native.ids {
		confirmed["codex:"+id] = true
	}
	if len(candidates) > 0 {
		s.mu.Lock()
		s.retryNative = queryErr != nil
		s.mu.Unlock()
	}
	if queryErr != nil && (force || ctx.Err() == nil) {
		a.log("确认 Codex 原生会话保存失败: " + queryErr.Error())
	}
	// All external history work finished before the app/Manager binding boundary.
	a.launch.mu.Lock()
	if !a.identityCurrent(s, force) || (!force && ctx.Err() != nil) {
		a.launch.mu.Unlock()
		return parentCtx.Err() == nil && a.identityCurrent(s, false)
	}
	for _, candidate := range candidates {
		key := ""
		s.mu.Lock()
		previous, wasBound := s.bound[candidate.identity.RuntimeToken]
		s.mu.Unlock()
		if queryErr != nil && wasBound && previous.ticket == candidate.ticket && previous.observation == candidate.identity && a.terms.IdentityBound(candidate.ticket, candidate.key) {
			confirmed[candidate.key] = true
		}
		if confirmed[candidate.key] {
			key = candidate.key
		}
		newlyBound := !wasBound || previous.ticket != candidate.ticket || previous.observation != candidate.identity || previous.key != key || !a.terms.IdentityBound(candidate.ticket, key)
		var reviewErr error
		applied, err := a.terms.ChangeIdentity(candidate.ticket, key, true, func() (func(), bool) {
			release, valid := source.GuardRestorationIdentity(candidate.identity)
			if !valid {
				return release, false
			}
			if key != "" && strings.HasPrefix(candidate.identity.RuntimeToken, "new-codex-review-") {
				reviewErr = a.store.BindReviewRuntime(candidate.identity.RuntimeToken, key)
				if reviewErr != nil {
					return release, false
				}
			}
			return release, true
		})
		if reviewErr != nil {
			a.log("保存审核关联失败: " + reviewErr.Error())
			_, suppressErr := a.terms.ChangeIdentity(candidate.ticket, "", true, func() (func(), bool) { return source.GuardRestorationIdentity(candidate.identity) })
			if suppressErr != nil {
				a.log("保存 Codex 待确认状态失败: " + suppressErr.Error())
			}
		}
		if err != nil {
			a.log("绑定 Codex 原生会话失败: " + err.Error())
		}
		s.mu.Lock()
		if applied && err == nil && key != "" {
			s.bound[candidate.identity.RuntimeToken] = identityBinding{candidate.ticket, candidate.identity, key}
		} else {
			delete(s.bound, candidate.identity.RuntimeToken)
		}
		s.mu.Unlock()
		if applied && err == nil && key != "" && newlyBound {
			a.signalHistoryChanged(provider.Codex)
			a.signalProviderUpdate()
		}
	}
	for _, candidate := range confirmedClaude {
		// A preallocated ID is authorized only by the exact history+directory check.
		token := candidate.record.RuntimeToken
		if !validClaudeReviewToken(token) || token != candidate.record.ChildID {
			continue
		}
		applied, err := a.terms.ChangeIdentity(candidate.ticket, token, false, nil)
		if err != nil {
			a.log("保存 Claude 审核恢复引用失败: " + err.Error())
			continue
		}
		if applied {
			s.mu.Lock()
			if s.claude[token] == candidate {
				delete(s.claude, token)
			}
			s.mu.Unlock()
			a.signalHistoryChanged(provider.Claude)
			a.signalProviderUpdate()
		}
	}
	a.launch.mu.Unlock()
	remaining, _, _ := a.pendingCodexIdentities(s, false)
	return len(remaining) > 0 || len(a.pendingClaudeIdentities(s)) > 0
}
func (a *App) runIdentityReconciler(ctx context.Context, s *identityReconcileState) {
	var timer *time.Timer
	var retry <-chan time.Time
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.wake:
		case <-retry:
		}
		pending := a.reconcileIdentities(ctx, s, false)
		if timer != nil {
			timer.Stop()
			timer = nil
			retry = nil
		}
		if pending {
			timer = time.NewTimer(time.Second)
			retry = timer.C
		}
	}
}

// Updating performs queries without live binding writes. The final save-first
// Manager capture below remains the sole commit/seal barrier on this path.
func (a *App) prepareIdentityExit(ctx context.Context, generation uint64) []claudeReviewIdentity {
	s := a.identityState()
	if s.generation != generation || !a.identityCurrent(s, true) {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	s.mu.Lock()
	activeCancel := s.cancel
	forcing := s.forcing
	s.mu.Unlock()
	if activeCancel != nil && !forcing {
		activeCancel()
	}
	select {
	case s.gate <- struct{}{}:
		defer func() { <-s.gate }()
	case <-ctx.Done():
		return nil
	}
	if !a.identityCurrent(s, true) || ctx.Err() != nil {
		return nil
	}
	candidates, _, restorable := a.pendingCodexIdentities(s, true)
	nativeDone := make(chan error, 1)
	if len(candidates) > 0 {
		go func() {
			_, err := identityQuery(ctx, &s.codexQuery, func(queryCtx context.Context) ([]string, error) { return restorable.RestorableSessions(queryCtx, true) })
			nativeDone <- err
		}()
	} else {
		nativeDone <- nil
	}
	confirmed := a.queryClaudeIdentities(ctx, s, a.pendingClaudeIdentities(s))
	if err := <-nativeDone; err != nil {
		s.mu.Lock()
		s.retryNative = true
		s.mu.Unlock()
		a.log("更新前确认 Codex 原生会话失败: " + err.Error())
	}
	return confirmed
}
func (a *App) claudeExitBindings(confirmed []claudeReviewIdentity) map[string]string {
	bindings := map[string]string{}
	for _, candidate := range confirmed {
		token := candidate.record.RuntimeToken
		if token == candidate.record.ChildID && validClaudeReviewToken(token) && a.terms.IdentityCurrent(candidate.ticket) {
			bindings[token] = token
		}
	}
	return bindings
}
