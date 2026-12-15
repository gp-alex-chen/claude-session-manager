package antigravity

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/agent"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

const antigravitySnapshotLimit = 256 << 10
const HelperFlag = "--internal-antigravity-status"

// The native background updater can create an independent Windows console.
// Managed processes keep their executable stable; updates remain available from
// the user's own terminal. Never change the parent or global CLI preference.
const antigravityDisableAutoUpdateEnv = "AGY_CLI_DISABLE_AUTO_UPDATE=true"

var errAntigravitySnapshotBusy = errors.New("Antigravity snapshot is being committed")

type Config struct {
	Lookup           func(string) (string, error)
	Getenv           func(string) string
	HelperExecutable string
	UserSettingsPath string
	TempRoot         string
	EventSink        provider.EventSink
	// WatchSnapshot observes the supplied snapshot path without granting identity
	// or file authority. On cancellation its channel must close after watch
	// resources have been released. Nil selects the native directory watcher.
	WatchSnapshot    func(context.Context, string) (<-chan struct{}, error)
	OnChange         func()
	OnHistoryChanged func()
	// Native identity observation is distinct from permission to restore. Review
	// metadata may retain this exact ID; only RestoreReferences grants restore.
	OnIdentity func(token, id string)
	OnError    func(error)
	History    provider.HistoryProvider
}

type antigravitySnapshot struct {
	ConversationID      string          `json:"conversation_id"`
	ConversationTitle   string          `json:"conversation_title"`
	AgentState          string          `json:"agent_state"`
	ConfirmationPending bool            `json:"tool_confirmation_pending"`
	TaskCount           int             `json:"task_count,omitempty"`
	Quota               json.RawMessage `json:"quota,omitempty"`
	PlanTier            string          `json:"plan_tier,omitempty"`
	QuotaObservedAt     int64           `json:"quota_observed_at,omitempty"`
	NativePID           uint32          `json:"native_pid,omitempty"`
	NativeStarted       uint64          `json:"native_started,omitempty"`
}

// Only documented display fields cross this boundary. Credentials, email,
// transcripts and unverified usage/restore claims are deliberately not stored.
func WriteSnapshot(input io.Reader, path string) error {
	data, err := io.ReadAll(io.LimitReader(input, antigravitySnapshotLimit+1))
	if err != nil {
		return err
	}
	if len(data) > antigravitySnapshotLimit {
		return errors.New("Antigravity status payload too large")
	}
	if trimmed := strings.TrimSpace(string(data)); !strings.HasPrefix(trimmed, "{") {
		return errors.New("Antigravity status must be a JSON object")
	}
	var snapshot antigravitySnapshot
	if err = json.Unmarshal(data, &snapshot); err != nil {
		return err
	}
	snapshot.Quota = sanitizeAntigravityQuota(snapshot.Quota)
	snapshot.NativePID, snapshot.NativeStarted = observeFileProcess()
	snapshot.PlanTier = antigravityTitle(snapshot.PlanTier)
	// Never accept a timestamp supplied in the CLI's payload.
	snapshot.QuotaObservedAt = time.Now().UnixMilli()
	data, err = json.Marshal(snapshot)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".status-*")
	if err != nil {
		return err
	}
	temp := f.Name()
	defer os.Remove(temp)
	if _, err = f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	unlock, err := lockAntigravitySnapshot(path, true)
	if err != nil {
		return err
	}
	defer unlock()
	return os.Rename(temp, path)
}

type antigravityRuntime struct {
	refreshMu    sync.Mutex
	dir          string
	snapshotPath string
	last         string
	info         agent.AgentInfo
	historyTitle string
	cancel       context.CancelFunc
	done         chan struct{}
	expectedID   string
	identitySeen bool
	ambiguous    bool
	closing      bool
	quota        provider.QuotaSnapshot
	usage        usageReading
	usageContext context.Context
	cancelUsage  context.CancelFunc
	usageDone    chan struct{}
	bin          string
}

type Adapter struct {
	config        Config
	metadata      *sharedAntigravityACP
	historyEpoch  uint64
	mu            sync.Mutex
	runtimes      map[string]*antigravityRuntime
	quotaVersion  uint64
	historyGate   chan struct{}
	historyCache  []provider.Session
	historyAt     time.Time
	historyErr    error
	now           func() time.Time
	watchSnapshot func(context.Context, string) (<-chan struct{}, error)
	watchUsage    snapshotWatch
}

func New(config Config) *Adapter {
	if config.Lookup == nil {
		config.Lookup = exec.LookPath
	}
	if config.Getenv == nil {
		config.Getenv = os.Getenv
	}
	if config.HelperExecutable == "" {
		config.HelperExecutable, _ = os.Executable()
	}
	watch := config.WatchSnapshot
	if watch == nil {
		watch = watchSnapshot
	}
	return &Adapter{config: config, metadata: newSharedAntigravityACP(openAntigravityACPProcess), runtimes: make(map[string]*antigravityRuntime), historyGate: make(chan struct{}, 1), now: time.Now, watchSnapshot: watch, watchUsage: watchSnapshot}
}

func (*Adapter) Descriptor() provider.Descriptor {
	return provider.Descriptor{ID: provider.Antigravity, Name: "Antigravity", ShortName: "AG", NewSessionRestorable: true,
		QuotaPush: true, UsagePush: true, FileSendMode: provider.FileSendTerminalGuarded, CompletionMode: provider.CompletionNone,
		TemporarySessionNote: "退出时确认保存后恢复", StatusKeyMode: provider.StatusKeyRuntime, StatusMode: provider.StatusModeRuntime}
}
func (*Adapter) ValidateSessionID(id string) error {
	if !provider.ValidUUID(id) {
		return errors.New("invalid Antigravity session UUID")
	}
	return nil
}

func (p *Adapter) resolveExecutable() (string, error) {
	if bin, err := p.config.Lookup("agy"); err == nil && filepath.IsAbs(bin) {
		return bin, nil
	}
	root := p.config.Getenv("LOCALAPPDATA")
	if home := p.config.Getenv("USERPROFILE"); filepath.IsAbs(home) {
		bin := filepath.Join(home, ".local", "bin", "agy.exe")
		if st, err := os.Stat(bin); err == nil && !st.IsDir() {
			return bin, nil
		}
	}
	if filepath.IsAbs(root) {
		bin := filepath.Join(root, "agy", "bin", "agy.exe")
		if st, err := os.Stat(bin); err == nil && !st.IsDir() {
			return bin, nil
		}
	}
	return "", errors.New("未检测到 Antigravity CLI，请先安装 agy")
}

func (p *Adapter) PrepareLaunch(ctx context.Context, req provider.OpenRequest) (provider.LaunchSpec, error) {
	return p.prepareLaunch(ctx, req, nil)
}

func (p *Adapter) prepareLaunch(ctx context.Context, req provider.OpenRequest, startup *antigravityStartupHistory) (provider.LaunchSpec, error) {
	if strings.ContainsAny(req.RuntimeToken, "\x00\r\n") {
		return provider.LaunchSpec{}, errors.New("invalid Antigravity runtime token")
	}
	resumeID := ""
	if req.Ref != nil {
		if req.Ref.Provider != provider.Antigravity {
			return provider.LaunchSpec{}, errors.New("session belongs to another agent")
		}
		if err := p.ValidateSessionID(req.Ref.ID); err != nil {
			return provider.LaunchSpec{}, err
		}
		resumeID = req.Ref.ID
	}
	key, _ := provider.EncodeKey(provider.SessionRef{Provider: provider.Antigravity, ID: resumeID})
	if !strings.HasPrefix(req.RuntimeToken, "new-antigravity-") && (resumeID == "" || req.RuntimeToken != key) {
		return provider.LaunchSpec{}, errors.New("invalid Antigravity runtime token")
	}
	bin, err := p.resolveExecutable()
	if err != nil {
		return provider.LaunchSpec{}, err
	}
	if st, err := os.Stat(bin); err != nil || st.IsDir() {
		return provider.LaunchSpec{}, errors.New("Antigravity 程序不可用")
	}
	if resumeID != "" {
		var list []provider.Session
		if startup != nil {
			if startup.owner != p || startup.bin != bin || !p.now().Before(startup.expires) {
				return provider.LaunchSpec{}, errors.New("启动恢复快照已过期或 CLI 程序已变化，请手动重新打开")
			}
			list = startup.sessions
		} else {
			list, err = p.readHistory(ctx, true, bin)
			if err != nil {
				return provider.LaunchSpec{}, err
			}
		}
		if err := ctx.Err(); err != nil {
			return provider.LaunchSpec{}, err
		}
		dir, err := normalizeAntigravityDirectory(req.Dir)
		if err != nil {
			return provider.LaunchSpec{}, err
		}
		found := false
		for _, session := range list {
			if session.Ref.Provider == provider.Antigravity && session.Ref.ID == resumeID {
				if !strings.EqualFold(session.Dir, dir) {
					return provider.LaunchSpec{}, errors.New("项目目录与 Antigravity 原生会话不一致，请刷新历史")
				}
				found = true
				break
			}
		}
		if !found {
			return provider.LaunchSpec{}, errors.New("Antigravity 原生历史中未找到该会话，请刷新历史；未启动新会话")
		}
		if st, err := os.Stat(dir); err != nil || !st.IsDir() {
			return provider.LaunchSpec{}, errors.New("Antigravity 会话的工作目录不存在或不可访问")
		}
	}
	if !filepath.IsAbs(p.config.HelperExecutable) {
		return provider.LaunchSpec{}, errors.New("Antigravity status helper is unavailable")
	}
	if p.config.TempRoot != "" {
		if !filepath.IsAbs(p.config.TempRoot) {
			return provider.LaunchSpec{}, errors.New("Antigravity runtime directory must be absolute")
		}
		if err = os.MkdirAll(p.config.TempRoot, 0700); err != nil {
			return provider.LaunchSpec{}, err
		}
	}
	root, err := os.MkdirTemp(p.config.TempRoot, "theone-agy-")
	if err != nil {
		return provider.LaunchSpec{}, err
	}
	fail := func(err error) (provider.LaunchSpec, error) { os.RemoveAll(root); return provider.LaunchSpec{}, err }
	settings := filepath.Join(root, "settings.json")
	// The shell expands a single environment variable instead of interpreting a
	// JSON string or an executable path as shell source. No global CLI settings
	// or project files are changed.
	// Keep the CLI's command string free of nested quotes. cmd resolves this
	// private shim from the terminal-only PATH; the shim safely quotes the host.
	helperName := "theone-antigravity-status.cmd"
	if err := os.WriteFile(filepath.Join(root, helperName), []byte("@echo off\r\n@\"%THEONE_AGY_HOST%\" "+HelperFlag+"\r\n"), 0600); err != nil {
		return fail(err)
	}
	payload := map[string]any{"statusLine": map[string]any{"type": "command", "command": helperName, "stack_with_default": true}}
	// A session-level override would replace an existing custom command even
	// with stack_with_default. Preserve that customization and conservatively
	// leave TheOne's status unknown for this terminal instead.
	if p.config.UserSettingsPath != "" {
		settingsData, readErr := os.ReadFile(p.config.UserSettingsPath)
		if readErr != nil && !os.IsNotExist(readErr) {
			return fail(readErr)
		}
		if readErr == nil {
			var existing struct {
				StatusLine struct {
					Command string `json:"command"`
					Enabled *bool  `json:"enabled"`
				} `json:"statusLine"`
			}
			if err := json.Unmarshal(settingsData, &existing); err != nil {
				return fail(fmt.Errorf("读取 Antigravity 设置失败: %w", err))
			}
			if existing.StatusLine.Command != "" && (existing.StatusLine.Enabled == nil || *existing.StatusLine.Enabled) {
				payload = map[string]any{}
			}
		}
	}
	data, _ := json.Marshal(payload)
	if err = os.WriteFile(settings, data, 0600); err != nil {
		return fail(err)
	}
	if req.RuntimeContext != nil {
		ctx = req.RuntimeContext
	}
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithCancel(ctx)
	r := &antigravityRuntime{dir: req.Dir, bin: bin, snapshotPath: filepath.Join(root, "snapshot.json"), cancel: cancel, done: make(chan struct{}), info: antigravityAgent(req.RuntimeToken, antigravitySnapshot{})}
	r.info.Cwd = req.Dir
	r.usageContext = ctx
	r.expectedID = resumeID
	if resumeID != "" {
		r.info.SessionID = resumeID
	}
	p.mu.Lock()
	if _, exists := p.runtimes[req.RuntimeToken]; exists {
		p.mu.Unlock()
		cancel()
		return fail(errors.New("Antigravity terminal already exists"))
	}
	p.runtimes[req.RuntimeToken] = r
	p.mu.Unlock()
	watch := p.watchSnapshot
	if watch == nil {
		watch = watchSnapshot
	}
	// Registration is synchronous and precedes the initial read. A rename that
	// races the read is retained by the armed directory request.
	changes, watchErr := watch(ctx, r.snapshotPath)
	if watchErr != nil {
		changes = nil
	}
	dirty := p.refresh(req.RuntimeToken, r)
	var once sync.Once
	cleanup := func() {
		once.Do(func() {
			cancel()
			<-r.done
			// The worker has drained its closed watch and reaped kernel handles.
			p.refreshFinal(req.RuntimeToken, r)
			p.mu.Lock()
			var revision uint64
			removed := p.runtimes[req.RuntimeToken] == r
			if removed {
				if r.quota.Status == "available" {
					p.quotaVersion++
					revision = p.quotaVersion
				}
				delete(p.runtimes, req.RuntimeToken)
			}
			p.mu.Unlock()
			if r.usageDone != nil {
				<-r.usageDone
			}
			p.removeRuntime(root)
			if revision != 0 {
				p.emit(provider.Event{Kind: provider.EventQuotaChanged, Revision: revision})
			}
			if removed {
				p.changed()
			}
		})
	}
	go p.runSnapshotWatch(ctx, req.RuntimeToken, r, changes, watch, dirty)

	env := provider.ExecutableEnvironment(bin, nil)
	// cmd honours this flag when resolving a bare executable name. A project
	// cannot shadow the private shim with a same-named file in its directory.
	env[0] = "PATH=" + root + string(os.PathListSeparator) + strings.TrimPrefix(env[0], "PATH=")
	env = append(env, "THEONE_AGY_EXE="+bin, "THEONE_AGY_SETTINGS="+settings, "THEONE_AGY_HOST="+p.config.HelperExecutable, "THEONE_AGY_SNAPSHOT="+r.snapshotPath)
	env = append(env, "THEONE_AGY_CONVERSATION="+resumeID)
	env = append(env, "NoDefaultCurrentDirectoryInExePath=1", antigravityDisableAutoUpdateEnv)
	args := []string{"--settings", settings}
	if resumeID != "" {
		args = []string{"--conversation", resumeID, "--settings", settings}
	}
	return provider.LaunchSpec{Command: "agy", Executable: bin, Args: args, Env: env, Close: cleanup}, nil
}

func (p *Adapter) emit(e provider.Event) {
	if p.config.EventSink != nil {
		e.Provider = provider.Antigravity
		p.config.EventSink(e)
	}
}

func (p *Adapter) changed() {
	p.emit(provider.Event{Kind: provider.EventStatusChanged})
	if p.config.OnChange != nil {
		p.config.OnChange()
	}
}

func (p *Adapter) removeRuntime(root string) {
	if err := os.RemoveAll(root); err == nil {
		return
	}
	// A callback may still be finishing after the PTY closes. Retry only this
	// adapter-owned directory, without blocking the UI's close/shutdown path.
	go func() {
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		deadline := time.NewTimer(2 * time.Second)
		defer deadline.Stop()
		for {
			select {
			case <-ticker.C:
				if err := os.RemoveAll(root); err == nil {
					return
				}
			case <-deadline.C:
				if err := os.RemoveAll(root); err != nil && p.config.OnError != nil {
					p.config.OnError(err)
				}
				return
			}
		}
	}()
}

// refresh reports whether a concurrent snapshot commit requires a dirty retry.
func (p *Adapter) refresh(token string, r *antigravityRuntime) bool {
	r.refreshMu.Lock()
	defer r.refreshMu.Unlock()
	unlock, lockErr := lockAntigravitySnapshot(r.snapshotPath, false)
	if errors.Is(lockErr, errAntigravitySnapshotBusy) {
		return true
	}
	var data []byte
	err := lockErr
	if lockErr == nil {
		var f *os.File
		f, err = openAntigravitySnapshot(r.snapshotPath)
		if err == nil {
			data, err = io.ReadAll(io.LimitReader(f, antigravitySnapshotLimit+1))
			f.Close()
		}
	}
	if unlock != nil {
		unlock()
	}
	var snapshot antigravitySnapshot
	if err != nil || len(data) > antigravitySnapshotLimit || json.Unmarshal(data, &snapshot) != nil {
		snapshot = antigravitySnapshot{}
	}
	p.mu.Lock()
	if p.runtimes[token] != r || r.closing || r.last == string(data) {
		p.mu.Unlock()
		return false
	}
	r.last = string(data)
	quota := antigravityQuota(snapshot)
	var quotaRevision uint64
	if antigravityQuotaChanged(r.quota, quota) {
		p.quotaVersion++
		quotaRevision = p.quotaVersion
	}
	r.quota = quota
	previous := r.info
	wasConfirmed := previous.IdentityConfirmed
	r.info = antigravityAgent(token, snapshot)
	if r.expectedID == "" && provider.ValidUUID(snapshot.ConversationID) {
		r.expectedID = snapshot.ConversationID
	}
	if r.expectedID != "" {
		if snapshot.ConversationID == r.expectedID {
			r.identitySeen = true
		} else if snapshot.ConversationID != "" || r.identitySeen {
			r.ambiguous = true
		}
		r.info.SessionID = r.expectedID
		r.info.IdentityConfirmed = r.identitySeen && !r.ambiguous
		if !r.info.IdentityConfirmed {
			r.info.State = "unknown"
			r.info.Status = "unknown"
			r.info.Name = ""
			r.info.WaitingFor = ""
			r.info.BackgroundTasks = 0
		}
	}
	r.info.Cwd = r.dir
	identity := ""
	if r.identitySeen && provider.ValidUUID(r.expectedID) {
		identity = r.expectedID
	}
	historyChanged := r.info.IdentityConfirmed && (!wasConfirmed || (r.info.Name != "" && r.info.Name != r.historyTitle))
	if historyChanged && r.info.Name != "" {
		r.historyTitle = r.info.Name
	}
	statusChanged := previous != r.info
	lostUsage := wasConfirmed && !r.info.IdentityConfirmed
	if !wasConfirmed && r.info.IdentityConfirmed && r.usageContext != nil && r.usageContext.Err() == nil {
		ctx, cancel := context.WithCancel(r.usageContext)
		r.cancelUsage = cancel
		r.usageDone = make(chan struct{})
		go p.runUsageWatch(ctx, token, r.expectedID, r)
	}
	if lostUsage && r.cancelUsage != nil {
		r.cancelUsage()
		r.usage = usageReading{}
	}
	p.mu.Unlock()
	if identity != "" {
		p.emit(provider.Event{Kind: provider.EventIdentityObserved, RuntimeToken: token, SessionID: identity})
		if p.config.OnIdentity != nil {
			p.config.OnIdentity(token, identity)
		}
	}
	if historyChanged {
		p.emit(provider.Event{Kind: provider.EventHistoryChanged})
		if p.config.OnHistoryChanged != nil {
			p.config.OnHistoryChanged()
		}
	}
	if quotaRevision != 0 {
		p.emit(provider.Event{Kind: provider.EventQuotaChanged, Revision: quotaRevision})
	}
	if statusChanged {
		p.changed()
	} else if p.config.OnChange != nil {
		// Legacy callback clients observed all changed snapshots.
		p.config.OnChange()
	}
	if lostUsage {
		p.emit(provider.Event{Kind: provider.EventUsageChanged, RuntimeToken: token, SessionID: identity})
	}
	return false
}

func antigravityAgent(token string, s antigravitySnapshot) agent.AgentInfo {
	name := antigravityTitle(s.ConversationTitle)
	info := agent.AgentInfo{Provider: string(provider.Antigravity), SessionID: token, RuntimeToken: token, Kind: "interactive", Name: name, State: "unknown", Status: "unknown"}
	info.BackgroundTasks = max(s.TaskCount, 0)
	if provider.ValidUUID(s.ConversationID) {
		info.SessionID = s.ConversationID
	}
	switch s.AgentState {
	case "working", "tool_use":
		info.State = "working"
		info.Status = "busy"
	case "idle":
		info.State = "idle"
		info.Status = "idle"
	case "error":
		info.State = "failed"
		info.Status = "error"
	}
	if s.ConfirmationPending {
		info.State = "blocked"
		info.Status = "waiting"
		info.WaitingFor = "approval"
	}
	return info
}

func (p *Adapter) Status(context.Context) ([]agent.AgentInfo, error) {
	// A direct query also observes the latest atomic snapshot. Tests need no
	// timer/sleep, and a paused event worker cannot leave a query behind.
	p.mu.Lock()
	runtimes := make(map[string]*antigravityRuntime, len(p.runtimes))
	for token, r := range p.runtimes {
		runtimes[token] = r
	}
	p.mu.Unlock()
	for token, r := range runtimes {
		p.refresh(token, r)
	}
	return p.Snapshot(context.Background())
}

// Snapshot reads only the latest committed in-memory status. Status remains
// the explicit active refresh API used by restore and file guards.
func (p *Adapter) Snapshot(context.Context) ([]agent.AgentInfo, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]agent.AgentInfo, 0, len(p.runtimes))
	for _, r := range p.runtimes {
		out = append(out, r.info)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].RuntimeToken < out[j].RuntimeToken })
	return out, nil
}

// RuntimeMatches is intentionally independent of persistence permission.
// Waiting for the expected ID can be reused; a switched runtime cannot.
func (p *Adapter) RuntimeMatches(token, id string) bool {
	expectedID, ok := p.runtimeSessionID(token, false)
	return ok && expectedID == id
}

// ConfirmedRuntimeSession resolves an observed identity for local metadata.
// It does not bind the runtime to a restorable session.
func (p *Adapter) ConfirmedRuntimeSession(token string) (string, bool) {
	return p.runtimeSessionID(token, true)
}

func (p *Adapter) runtimeSessionID(token string, requireObserved bool) (string, bool) {
	p.mu.Lock()
	r := p.runtimes[token]
	p.mu.Unlock()
	if r == nil {
		return "", false
	}
	p.refresh(token, r)
	r.refreshMu.Lock()
	defer r.refreshMu.Unlock()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.runtimes[token] != r || r.closing || r.ambiguous || (requireObserved && !r.identitySeen) {
		return "", false
	}
	return r.expectedID, true
}

// The executable and settings paths are passed as environment values, not
// inserted into shell source. This also handles spaces, Unicode, %, &, and !.
func ShellCommand(shell string, spec provider.LaunchSpec) (string, error) {
	resume := len(spec.Args) == 4 && spec.Args[0] == "--conversation" && provider.ValidUUID(spec.Args[1]) && spec.Args[2] == "--settings"
	if spec.Command != "agy" || (!resume && (len(spec.Args) != 2 || spec.Args[0] != "--settings")) {
		return "", fmt.Errorf("invalid Antigravity launch specification")
	}
	if shell == "pwsh" {
		const exitWrapPrefix = `$global:LASTEXITCODE = $null; `
		const exitWrapSuffix = `; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (-not $?) { exit 1 }`
		if resume {
			return `pwsh -NoLogo -NoProfile -Command "` + exitWrapPrefix + `& $env:THEONE_AGY_EXE --conversation $env:THEONE_AGY_CONVERSATION --settings $env:THEONE_AGY_SETTINGS` + exitWrapSuffix + `"`, nil
		}
		return `pwsh -NoLogo -NoProfile -Command "` + exitWrapPrefix + `& $env:THEONE_AGY_EXE --settings $env:THEONE_AGY_SETTINGS` + exitWrapSuffix + `"`, nil
	}
	if resume {
		return `cmd /d /v:off /s /c ""%THEONE_AGY_EXE%" --conversation "%THEONE_AGY_CONVERSATION%" --settings "%THEONE_AGY_SETTINGS%""`, nil
	}
	return `cmd /d /v:off /s /c ""%THEONE_AGY_EXE%" --settings "%THEONE_AGY_SETTINGS%""`, nil
}
