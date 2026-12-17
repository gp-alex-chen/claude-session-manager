package app

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/notify"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/antigravity"
	"github.com/gp-alex-chen/claude-session-manager/internal/session"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/gp-alex-chen/claude-session-manager/internal/terminal"
	"github.com/gp-alex-chen/claude-session-manager/internal/usage"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type SessionInfo struct {
	ID          string `json:"id"`
	Dir         string `json:"dir"`
	Name        string `json:"name"`
	Alias       string `json:"alias,omitempty"`
	Time        string `json:"time"`
	UpdatedAtMs int64  `json:"updatedAtMs,omitempty"`
	Provider    string `json:"provider"`
	RawID       string `json:"rawId"`
}

// App is the Wails facade and the composition root of the domain coordinators.
//
// Preserve the established lock partial order (locks on the same line may
// be acquired independently, not in an arbitrary reverse order):
//
//	launch.mu -> launch.agentMu -> adoptions.mu -> terminal Manager
//	launch.mu -> lifecycle.mu
//	launch.agentMu -> restore.mu -> lifecycle.mu
//	launch.agentMu -> lifecycle.mu
//	adoptions.mu -> lifecycle.mu
//	notificationMu -> lifecycle.mu
//	review.deleteMu -> launch.mu
//	terminal Manager lifecycle -> provider restoration identity guard
//	review.workflowMu -> dispatch lease -> launch/lifecycle operations
//
// Startup intent in restore is guarded by lifecycle.mu; batches by restore.mu.
// In particular revoke releases lifecycle.mu before taking restore.mu.
// Identity reconciliation queries run outside launch and Manager locks.
// Antigravity metadata preparation, review physical close tickets, and
// notification execution stay outside the global launch locks. Ordinary
// launch and the final atomic terminate/persist boundary retain their
// existing serialization (including the Manager locks).
type App struct {
	lifecycle           lifecycleCoordinator
	restore             restoreCoordinator
	launch              launchCoordinator
	adoptions           adoptionTracker
	review              reviewCoordinator
	fileTasks           fileTaskCoordinator
	events              atomic.Pointer[eventDispatcher]
	identities          identityReconciler
	renameMu            sync.Mutex
	notificationMu      sync.Mutex // serializes notification configuration
	terms               *terminal.Manager
	store               *state.Store
	lookPath            func(string) (string, error)
	debugLog            func(string)
	emitEventFn         func(context.Context, string, ...interface{})
	chooseDirFn         func(context.Context, runtime.OpenDialogOptions) (string, error)
	usageScanner        *usage.Scanner
	providers           *provider.Registry
	quotaCache          *provider.QuotaCache
	resetCredits        *provider.ResetCreditService // guarded by lifecycle.mu
	resetCreditsEpoch   uint64                       // guarded by lifecycle.mu
	notificationProgram *notify.ProgramService       // guarded by lifecycle.mu
	devFrontendDir      string                       // guarded by lifecycle.mu
	sessionCatalog      *session.Catalog
}

func NewApp() *App {
	return NewAppWithStore(state.Default())
}

func NewAppWithStore(store *state.Store) *App {
	if store == nil {
		store = state.Default()
	}
	a := &App{
		store:          store,
		lookPath:       exec.LookPath,
		debugLog:       agent.DebugLog,
		chooseDirFn:    runtime.OpenDirectoryDialog,
		usageScanner:   defaultUsageScanner(),
		sessionCatalog: defaultSessionCatalog(),
		adoptions: adoptionTracker{
			pending: make(map[string]*pendingAdoption), cancelled: make(map[string]struct{}),
		},
		review: reviewCoordinator{feedbackWake: make(chan struct{}, 1)},
	}
	a.events.Store(newEventDispatcher())
	a.terms = terminal.NewManager(terminal.Callbacks{}, func(ids []string) error {
		return a.store.SaveOpen(ids)
	})
	a.terms.SetPersistErrorHandler(func(err error) { a.log("持久化打开会话失败: " + err.Error()) })
	a.providers = a.newProviderRegistry(true)
	a.quotaCache = provider.NewQuotaCache(func(ctx context.Context, id provider.ID) (provider.QuotaSnapshot, error) {
		return a.providers.AccountQuota(ctx, id)
	})
	return a
}

var userHomeDir = os.UserHomeDir

func defaultUsageScanner() *usage.Scanner {
	home, err := userHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return nil
	}
	return usage.NewScanner(filepath.Join(home, ".claude", "projects"))
}
func defaultSessionCatalog() *session.Catalog {
	home, err := userHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return nil
	}
	return session.NewCatalog(filepath.Join(home, ".claude", "projects"))
}
func (a *App) startup(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithCancel(ctx)
	dispatcher := newEventDispatcher()
	sink := func(e provider.Event) { a.acceptEventOn(dispatcher, e) }
	observeClaudeHistory := claudeHistoryObserver(sink)
	watcher := agent.NewWatcherWithObserver(func([]agent.AgentInfo) {
		sink(provider.Event{Kind: provider.EventStatusChanged, Provider: provider.Claude})
	}, func(list []agent.AgentInfo) {
		observeClaudeHistory(list)
		// Every successful Claude snapshot (including the first empty one)
		// reaches the notification state machine in observation order.
		a.bridgeNotificationStatus(ctx, provider.Claude, list)
	})
	// Register the candidate before stopping the old watcher. Stop may wait on
	// its fetch loop, so it must never run while lifecycle.mu is held.
	a.launch.mu.Lock()
	a.lifecycle.mu.Lock()
	old := a.lifecycle.watcher
	oldCancel := a.lifecycle.cancel
	oldNotifications := a.notificationProgram
	a.notificationProgram = nil
	a.lifecycle.id++
	lifecycleID := a.lifecycle.id
	identityState := a.identities.reset(lifecycleID)
	a.events.Store(dispatcher)
	a.lifecycle.ctx = ctx
	a.lifecycle.stopping = false
	_, startupRefsErr := a.captureStartupRestoreReferencesLocked()
	a.lifecycle.stoppingDone = nil
	a.lifecycle.cancel = cancel
	a.lifecycle.watcher = watcher
	a.lifecycle.mu.Unlock()
	a.launch.mu.Unlock()
	a.invalidateSessionRestoreGenerations(lifecycleID, true, false)
	if startupRefsErr != nil {
		a.log("读取启动恢复清单失败: " + startupRefsErr.Error())
	}
	if oldCancel != nil {
		oldCancel()
	}
	if oldNotifications != nil {
		oldNotifications.Close()
	}
	if old != nil {
		old.Stop()
	}
	// Recheck the generation before installing callbacks or starting the
	// candidate. A concurrent Startup/Shutdown may have made it stale.
	a.notificationMu.Lock()
	notificationConfig, configErr := a.store.NotificationConfig()
	if configErr != nil {
		notificationConfig = state.DefaultNotificationConfig()
	}
	a.lifecycle.mu.Lock()
	var oldWindowIcon *notify.WindowIcon
	current := a.lifecycle.id == lifecycleID && a.lifecycle.watcher == watcher
	if current {
		a.beginProviderServices()
		a.notificationProgram = notify.NewProgramService(ctx, notificationConfig)
		if a.lifecycle.completionBadge != nil {
			a.lifecycle.completionBadge.Close()
		}
		a.lifecycle.completionBadge = notify.NewTaskbarBadge()
		go a.lifecycle.completionBadge.Run(ctx)
		oldWindowIcon = a.lifecycle.windowIcon
		a.lifecycle.windowIcon = notify.NewWindowIcon()
		go a.lifecycle.windowIcon.Run(ctx)
		a.terms.SetCallbacks(terminal.Callbacks{
			Data: func(token, data string) { runtime.EventsEmit(ctx, "term:data", token, data) },
			Exit: func(token string, info terminal.ExitInfo) { runtime.EventsEmit(ctx, "term:exit", token, info) },
		})
		watcher.Start(ctx)
		go a.runProviderEvents(ctx, dispatcher)
		sink(provider.Event{Kind: provider.EventStatusChanged})
	}
	a.lifecycle.mu.Unlock()
	a.notificationMu.Unlock()
	if oldWindowIcon != nil {
		oldWindowIcon.Close()
	}
	if current {
		a.startClaudeProjectsWatch(ctx, dispatcher)
		a.startDevCSSWatch(ctx)
		a.initializeReviewIdentities(identityState)
		go a.runIdentityReconciler(ctx, identityState)
		a.identities.signal()
		a.recoverReviewFeedback()
		if a.reviewFeedbackCurrent(ctx) {
			go a.runReviewFeedback(ctx)
			go a.runFileDeliveryWatch(ctx)
		}
	}
	if !current {
		cancel()
	}
}
func (a *App) shutdown(context.Context) {
	generation, done, owner := a.claimShutdownStop()
	if !owner {
		return
	}
	defer a.completeStop(generation, done, false)
	a.cancelAgentLaunches(generation)
	refs := a.antigravityRestoreReferences()
	a.launch.mu.Lock()
	var notifications *notify.ProgramService
	defer func() {
		a.launch.mu.Unlock()
		if notifications != nil {
			notifications.Close()
		}
	}()
	a.lifecycle.mu.Lock()
	current := a.lifecycle.id == generation && a.lifecycle.stopping
	a.lifecycle.mu.Unlock()
	if !current {
		return
	}
	// Stop delivery before shutdown snapshots or terminal exits can be observed.
	a.lifecycle.mu.Lock()
	notifications = a.notificationProgram
	a.notificationProgram = nil
	a.lifecycle.mu.Unlock()
	if notifications != nil {
		notifications.Stop()
	}
	// Capture native identities even when the UI has never queried agents.
	a.sealProviderRestoration()
	identityState := a.identityState()
	a.launch.mu.Unlock()
	a.reconcileIdentities(context.Background(), identityState, true)
	a.launch.mu.Lock()
	a.lifecycle.mu.Lock()
	current = a.lifecycle.id == generation && a.lifecycle.stopping
	a.lifecycle.mu.Unlock()
	if !current {
		return
	}
	a.lifecycle.mu.Lock()
	watcher := a.lifecycle.watcher
	cancel := a.lifecycle.cancel
	a.lifecycle.id++
	a.lifecycle.watcher = nil
	a.lifecycle.ctx = nil
	a.lifecycle.cancel = nil
	badge := a.lifecycle.completionBadge
	a.lifecycle.completionBadge = nil
	icon := a.lifecycle.windowIcon
	a.lifecycle.windowIcon = nil
	a.lifecycle.mu.Unlock()
	if badge != nil {
		badge.Close()
	}
	if icon != nil {
		icon.Close()
	}
	if watcher != nil {
		watcher.Stop()
	}
	if err := a.finishTerminals(refs, generation, false); err != nil {
		a.log("保存退出恢复清单失败: " + err.Error())
	}
	a.closeProviderServices()
	if cancel != nil {
		cancel()
	}
}
func (a *App) Startup(ctx context.Context)  { a.startup(ctx) }
func (a *App) Shutdown(ctx context.Context) { a.shutdown(ctx) }
func (a *App) ListSessions() []SessionInfo {
	return a.listProviderSessions(nil).Sessions
}

type ProviderSessionsResult struct {
	Sessions           []SessionInfo `json:"sessions"`
	ArchivedSessions   []SessionInfo `json:"archivedSessions"`
	SucceededProviders []string      `json:"succeededProviders"`
	Warnings           []string      `json:"warnings"`
}

func (a *App) ListSessionsForProviders(ids []string) (ProviderSessionsResult, error) {
	return a.filteredProviderSessions(ids, false)
}

func (a *App) RefreshSessionsForProviders(ids []string) (ProviderSessionsResult, error) {
	return a.filteredProviderSessions(ids, true)
}

func (a *App) ListHiddenSessionsForProviders(ids []string) (ProviderSessionsResult, error) {
	result, err := a.filteredProviderSessions(ids, false)
	result.Sessions = result.ArchivedSessions
	result.ArchivedSessions = nil
	return result, err
}
func (a *App) filteredProviderSessions(ids []string, fresh bool) (ProviderSessionsResult, error) {
	if len(ids) == 0 {
		return ProviderSessionsResult{}, errors.New("至少选择一种会话来源")
	}
	out := make([]provider.ID, 0, len(ids))
	seen := make(map[string]bool)
	for _, id := range ids {
		if _, err := a.providers.Lookup(provider.ID(id)); err != nil {
			return ProviderSessionsResult{}, err
		}
		if !seen[id] {
			out = append(out, provider.ID(id))
			seen[id] = true
		}
	}
	if fresh {
		list, succeeded, warnings := a.providers.RefreshSessions(a.runtimeContext(), out)
		return a.formatProviderSessions(list, succeeded, warnings), nil
	}
	return a.listProviderSessions(out), nil
}
func (a *App) listProviderSessions(ids []provider.ID) ProviderSessionsResult {
	list, succeeded, warnings := a.providers.QuerySessions(a.runtimeContext(), ids)
	return a.formatProviderSessions(list, succeeded, warnings)
}

func (a *App) formatProviderSessions(list []provider.Session, succeeded []provider.ID, warnings []error) ProviderSessionsResult {
	result := ProviderSessionsResult{
		Sessions: []SessionInfo{}, ArchivedSessions: []SessionInfo{},
		SucceededProviders: []string{}, Warnings: []string{},
	}
	st, err := a.store.Load()
	if err != nil {
		a.DebugLog("读取 favorites.json 失败: " + err.Error())
	}
	hidden, aliases := st.HiddenSet(), st.Aliases
	for _, id := range succeeded {
		result.SucceededProviders = append(result.SucceededProviders, string(id))
	}
	for _, warning := range warnings {
		a.log("读取会话目录失败: " + warning.Error())
		result.Warnings = append(result.Warnings, warning.Error())
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].Time.After(list[j].Time) })
	for _, s := range list {
		key, err := provider.EncodeKey(s.Ref)
		if err != nil {
			continue
		}
		name, alias := s.Name, ""
		p, _ := a.providers.Lookup(s.Ref.Provider)
		_, nativeRename := p.(provider.RenameProvider)
		if n := aliases[key]; n != "" && !nativeRename {
			name, alias = n, n
		}
		when := "时间未知"
		var updatedAtMs int64
		if !s.Time.IsZero() {
			when = s.Time.Format("01-02 15:04")
			if ms := s.Time.UnixMilli(); ms > 0 {
				updatedAtMs = ms
			}
		}
		row := SessionInfo{ID: key, Dir: s.Dir, Name: name, Alias: alias, Time: when, UpdatedAtMs: updatedAtMs, Provider: string(s.Ref.Provider), RawID: s.Ref.ID}
		if hidden[key] {
			result.ArchivedSessions = append(result.ArchivedSessions, row)
		} else {
			result.Sessions = append(result.Sessions, row)
		}
	}
	return result
}
func (a *App) ListHiddenSessions() []SessionInfo {
	return a.listProviderSessions(nil).ArchivedSessions
}
func (a *App) sessionSnapshot() []*session.Session {
	snapshot, err := a.sessionSnapshotDetailed()
	if err != nil {
		a.log("读取会话目录失败: " + err.Error())
	}
	return snapshot
}
func (a *App) sessionSnapshotDetailed() ([]*session.Session, error) {
	if a.sessionCatalog == nil {
		return nil, errors.New("Claude 会话目录不可用")
	}
	snapshot, warnings := a.sessionCatalog.SnapshotWithWarnings()
	if len(warnings) != 0 {
		return snapshot, errors.New(strings.Join(warnings, "; "))
	}
	return snapshot, nil
}
func (a *App) StartSession(id, dir string) (string, error) {
	if err := a.reviewDeletionError(id); err != nil {
		return "", err
	}
	ref, err := provider.DecodeKey(id)
	if err != nil {
		return "", err
	}
	if a.terms.IsRunning(id) {
		if !a.agentRuntimeMatches(id, ref) {
			return "", errors.New("此终端已切换会话或身份不明确，请先关闭该终端再恢复原会话")
		}
		a.noteStartupSessionStarted(id)
		return id, nil
	}
	if err := a.startAgentPTY(id, ref.Provider, &ref, dir); err != nil {
		return "", err
	}
	return id, nil
}
func (a *App) StartNew(dir string) (string, error) {
	return a.StartNewAgent(string(provider.Claude), dir)
}
func (a *App) StartNewAgent(agentID, dir string) (string, error) {
	token := "new-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	if agentID != string(provider.Claude) {
		token = "new-" + agentID + "-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	if err := a.startAgentPTY(token, provider.ID(agentID), nil, dir); err != nil {
		return "", err
	}
	return token, nil
}
func (a *App) startPTY(token, cmdLine, dir string) error {
	if a.launch.startPTYFn != nil {
		err := a.launch.startPTYFn(token, cmdLine, dir)
		if err == nil {
			a.clearAdoptionCancellation(token)
		}
		return err
	}
	err := a.terms.Start(token, cmdLine, dir)
	if err == nil {
		a.clearAdoptionCancellation(token)
	}
	return err
}
func (a *App) TermWrite(token, b64 string) {
	raw, err := terminal.DecodeInput(b64)
	if err == nil {
		a.terms.Write(token, raw)
	}
}
func (a *App) TermResize(token string, cols, rows int) { a.terms.Resize(token, cols, rows) }
func (a *App) TermKill(token string) {
	a.cancelPendingAdoption(token)
	a.killAgentRuntime(token)
}
func (a *App) NotifyBeep() { notify.Beep() }
func (a *App) claudeCmd(sessionID string) (string, error) {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID != "" {
		if err := validateSessionID(sessionID); err != nil {
			return "", err
		}
	}
	var ref *provider.SessionRef
	if sessionID != "" {
		ref = &provider.SessionRef{Provider: provider.Claude, ID: sessionID}
	}
	return a.providerCommand(provider.Claude, ref, "")
}
func (a *App) providerCommand(agentID provider.ID, ref *provider.SessionRef, dir string) (string, error) {
	spec, err := a.providers.PrepareLaunch(a.runtimeContext(), agentID, provider.OpenRequest{Ref: ref, Dir: dir})
	if err != nil {
		return "", err
	}
	return a.renderAgentCommand(agentID, spec)
}

func (a *App) renderAgentCommand(agentID provider.ID, spec provider.LaunchSpec) (string, error) {
	// Preserve legacy Claude startup; new providers fail before a PTY is
	// created when their executable is unavailable.
	if agentID != provider.Claude {
		if spec.Executable != "" {
			st, err := os.Stat(spec.Executable)
			if !filepath.IsAbs(spec.Executable) || err != nil || st.IsDir() {
				return "", fmt.Errorf("已解析的 %s 程序不可用，请检查安装或重新打开终端", agentID)
			}
		} else if _, err := a.lookPath(spec.Command); err != nil {
			return "", fmt.Errorf("未检测到 %s CLI，请先安装并加入 PATH", agentID)
		}
	}
	if agentID == provider.Antigravity {
		shell := a.GetShell()
		if shell == "pwsh" && !a.shellAvailable("pwsh") {
			shell = "cmd"
		}
		return antigravity.ShellCommand(shell, spec)
	}
	command := spec.Command
	if len(spec.Args) > 0 {
		command += " " + strings.Join(spec.Args, " ")
	}
	if a.GetShell() == "pwsh" {
		if a.shellAvailable("pwsh") {
			return `pwsh -NoLogo -Command "$global:LASTEXITCODE = $null; ` + command + `; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (-not $?) { exit 1 }"`, nil
		}
		a.DebugLog("pwsh 当前不可用，会话回退 cmd 启动")
	}
	return "cmd /c " + command, nil
}
func (a *App) log(msg string) {
	if a.debugLog != nil {
		a.debugLog(msg)
	}
}
func (a *App) DebugLog(msg string) { a.log(msg) }
func (a *App) runtimeContext() context.Context {
	return a.lifecycle.runtimeContext()
}
func (c *lifecycleCoordinator) runtimeContext() context.Context {
	c.mu.Lock()
	ctx := c.ctx
	c.mu.Unlock()
	if ctx == nil {
		return context.Background()
	}
	return ctx
}
func (a *App) claudeAgents(context.Context) []agent.AgentInfo {
	a.lifecycle.mu.Lock()
	watcher := a.lifecycle.watcher
	a.lifecycle.mu.Unlock()
	if watcher == nil {
		return []agent.AgentInfo{}
	}
	return watcher.Snapshot()
}
func (a *App) GetVersion() string { return Version }

// GetUsageSummary returns token usage for a session and its project. When the
// user home cannot be resolved, the scanner is unavailable rather than
// falling back to a relative path that could scan the current directory.
func (a *App) GetUsageSummary(sessionID, projectDir string) usage.Summary {
	ref := provider.SessionRef{Provider: provider.Claude, ID: sessionID}
	if sessionID != "" {
		var err error
		if strings.HasPrefix(sessionID, "new-codex-") {
			ref = provider.SessionRef{Provider: provider.Codex, ID: sessionID}
		} else {
			ref, err = provider.DecodeKey(sessionID)
		}
		if err != nil {
			return usage.Summary{Warnings: []string{err.Error()}}
		}
	}
	return a.providers.Usage(a.runtimeContext(), ref, projectDir)
}
func (a *App) claudeUsage(sessionID, projectDir string) usage.Summary {
	if a.usageScanner == nil {
		return usage.Summary{Warnings: []string{"usage scanner unavailable"}}
	}
	return a.usageScanner.Scan(sessionID, projectDir)
}
