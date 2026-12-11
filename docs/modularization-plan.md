# TheOne 代码去重与模块化重构工程方案

创建日期：2026-12-10；最后更新：2026-12-11（保留原实施审核记录，追加后续收尾状态）。规划基线：`main` / `4739659`（`feat(sessions): unify agent history refresh`）。

## 1. 目标与非目标

### 目标

在保持现有全部产品行为、持久化格式、安全边界与测试契约不变的前提下，按 **阶段 1（去重与公共基础件） → 阶段 2（核心大文件/上帝对象拆分） → 阶段 3（包级架构治理与可选瘦身）** 三个阶段完成以下改进：

1. 消除后端 Go 与前端 JS 中已出现漂移的重复实现（Windows Job Object 进程树管理、Codex RPC 握手、Claude SDK helper 调用与有界写入器、JSON 文档锁事务、前端 Modal 焦点循环与身份解析）。
2. 将当前膨胀最严重的单文件/上帝对象拆分为职责单一、状态归属清晰、可独立单测的协作者模块（`frontend/src/sessions/controller.js`、`internal/app.App`、`internal/provider`）。
3. 理顺包依赖方向，消除 `internal/terminal` 对上层 `internal/provider` / `internal/session` 的反向耦合。
4. 消除不必要的磁盘与锁空转（审核重复读盘、旧版反馈队列每秒轮询磁盘）。

### 非目标

- 不更改任何用户可见的 UI 布局、交互流程、文案语义或快捷键。
- 不更改任何本地 JSON 状态文件位置与 schema（`favorites.json`、`open-sessions.json`、`settings.json`、`projects.json`、`preferences.json`、`reviews.json`、`file-tasks.json`、`notification.json`、`codex-native-tools.json`）。
- 阶段 1 与阶段 2 不改变 `internal/app.App` 暴露给 Wails 的 72 个公开方法签名；遗留绑定清理仅放在阶段 3 可选项，需单独确认。
- 不顺手升级 Go/npm 依赖、不改写已有历史提交、不批量改动无关文件换行符。

---

## 2. 红线约束与不可变契约

所有重构步骤必须满足以下不变量：

| 类别 | 不可变契约 | 对应验证点 |
| --- | --- | --- |
| **Wails 绑定边界** | `internal/app.App` 导出方法、`frontend/wailsjs/go/app/App.js` 与 `frontend/src/api/backend.js` 严格一致 | `frontend/test/backend-bindings.test.js`、`internal/app/app_test.go` |
| **持久化与多实例并发** | `Store` 保持进程内锁 + 跨进程文档锁 + 临时文件原子替换；缺文件返回安全默认，损坏文件返回安全默认与诊断错误且不静默覆盖 | `go test ./internal/state`、`internal/app/startup_restore_test.go` |
| **应用与终端锁序** | `App.launchMu -> lifecycleMu`；`agentLaunchMu -> restoreMu`；`Manager.lifecycleMu -> mu -> ptyRef.opMu -> ptyRef.mu`；`FileInputUnchanged` 严禁阻塞等待 `Manager` 锁（必须 `TryLock`） | `go test -race ./internal/terminal ./internal/app` |
| **Codex 锁序** | 保持 `writeGate -> referenceMu -> registry/observation mu`；`ClaimRuntimeClose` 不在锁内等待 `writeGate` 或关闭 PTY | `go test -race ./internal/provider` |
| **Windows 进程树隔离** | 共享 Codex app-server、Claude quota helper、自定义通知子进程必须绑定 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，挂起启动并绑定后才放行 | `internal/provider/quota_job_*`、`internal/notify/program_windows*` |
| **安全文件系统与审核删除** | 审核目录保持 Windows 相对目录句柄逐级打开与卷号/FileID 校验；原生删除保持先认领关闭、锁外清理、再只读核验；输出限流器严禁暴露 `bytes.Buffer.ReadFrom` | `internal/app/review_*_test.go`、`internal/provider/native_delete_*_test.go` |
| **前端架构与 CSS 契约** | `frontend/src/state/app-state.js` 为共享状态唯一来源；`style.css` 导入顺序与 CSS 变量受契约测试保护 | `frontend/test/css-architecture.test.js`、`cd frontend; npm test` |
| **执行节奏** | 强制一步一任务；每个子任务单独验证通过后才进入下一步；改动仅限该步声明的文件范围 | 每步对应验收矩阵 |

---

## 3. 总体路线图（1 → 2 → 3）

```mermaid
flowchart TD
    P1["阶段 1：公共基础件与高频去重（低风险）"]
    T11["1.1 internal/winproc 进程树管理"]
    T12["1.2 provider 有界写入器 + Claude Helper 封装"]
    T13["1.3 Codex RPC 统一握手封装"]
    T14["1.4 internal/state 通用 JSON 文档事务"]
    T15["1.5 internal/app 读盘去重 + 旧队列按需唤醒"]
    T16["1.6 前端公共 Modal 与焦点循环"]
    T17["1.7 前端会话身份查询 + 投递状态渲染共用"]

    P2["阶段 2：核心大文件与上帝对象拆分（中风险）"]
    T21["2.1 拆分 frontend/src/sessions/controller.js"]
    T22["2.2 internal/app 领域协作者拆分"]
    T23["2.3 抽取 internal/reviewfs 安全文件系统包"]

    P3["阶段 3：包级架构治理与可选瘦身（中偏高风险）"]
    T31["3.1 拆分 internal/provider 为子包"]
    T32["3.2 解耦 internal/terminal 反向依赖"]
    T33["3.3（可选）Claude SDK 构建脚本与单 Bundle 瘦身"]
    T34["3.4（可选）遗留绑定评估清理与 menus.css 拆分"]

    P1 --> T11 --> T12 --> T13 --> T14 --> T15 --> T16 --> T17
    T17 --> P2
    P2 --> T21 --> T22 --> T23
    T23 --> P3
    P3 --> T31 --> T32
    T32 -.按需确认.-> T33
    T32 -.按需确认.-> T34
```

> 说明：阶段 1 内部后端任务（1.1–1.5）与前端任务（1.6–1.7）文件范围完全不重叠，如需并行推进可在独立 worktree 分别执行；但建议仍按上述编号顺序逐项完成验收。

---

## 4. 阶段 1：公共基础件抽取与高频冗余清理

### Task 1.1：抽取 `internal/winproc` 统一 Windows 进程树与挂起启动

- **问题与现状**
  - `internal/provider/quota_job_windows.go`、`internal/provider/codex_shared_process_windows.go`、`internal/notify/program_windows.go` 重复实现 `CreateJobObject(KILL_ON_JOB_CLOSE)`、`CREATE_NO_WINDOW | CREATE_SUSPENDED`、`AssignProcessToJobObject` 和 `ntdll.NtResumeProcess`。
  - `internal/provider/process_windows.go` 与多处命令构造重复配置无窗口子进程属性；共享 Codex 启动复用了命名令人困惑的 `newQuotaProcessJob()`。
- **目标设计**
  - 新增内部包 `internal/winproc`（配 `job_windows.go` / `job_other.go` 及单元测试 `job_windows_test.go`）：
    - `ConfigureHidden(cmd *exec.Cmd)`：设置隐藏控制台窗口属性。
    - `type Job struct`：提供 `NewJob() (*Job, error)`、`AttachPID(pid int) error`、`Terminate(exitCode uint32) error`、`Close() error`（幂等）。
    - `StartSuspendedInJob(cmd *exec.Cmd) (stop func(), err error)`：创建 Job → 设置 `CREATE_NO_WINDOW | CREATE_SUSPENDED` 与 `cmd.Cancel` → `cmd.Start()` → `Attach` → `NtResumeProcess`；任一步失败立即 kill + wait + close job。
    - `RunSuspendedInJob(cmd *exec.Cmd) error`：同步执行版本，供 `internal/notify` 复用，保留“取消先 `TerminateJobObject` 再兜底 `cmd.Process.Kill()`”的竞态保护。
  - `internal/provider/claude_quota.go` 继续保留自身 `stdin` `"start\n"` gate + graceful `cmd.Cancel = stdin.Close()` 语义，改为调用 `winproc.NewJob()` / `job.AttachPID(...)`。
- **允许修改范围**
  - 新增：`internal/winproc/*`
  - 修改：`internal/provider/codex_shared_process_windows.go`、`internal/provider/codex_shared_process_other.go`、`internal/provider/claude_quota.go`、`internal/provider/process_windows.go`、`internal/notify/program_windows.go`、`internal/notify/program_other.go`
  - 移除：`internal/provider/quota_job_windows.go`、`internal/provider/quota_job_other.go`
- **验收与测试**
  - `go test -race ./internal/winproc ./internal/provider ./internal/notify`
  - `go vet ./...`
  - Windows 实机可选加强：`go test -tags integration ./internal/provider -run TestQuotaHelperWindowsProcessLifecycleIntegration -v`

---

### Task 1.2：统一 `internal/provider` 有界写入器与 Claude SDK Helper 调用器

- **问题与现状**
  - `reviewModelOutput`（`review_models.go`）嵌入 `bytes.Buffer`，被 `native_delete.go` 借用时超限会误报“模型列表输出超过限制”，且调用方必须手写 `struct{ io.Writer }{&out}` 规避 `io.Copy`/`ReadFrom` 绕过限额。
  - `reviewTextSink`（`claude_review_text.go`）重复实现了同类 write-only 限流器。
  - `RenameClaude`（`claude_rename.go`）、`DeleteClaude`（`native_delete.go`）、`ReadClaudeReviewText`（`claude_review_text.go`）三处重复拼装 `exec.CommandContext(ctx, node, "-", payload)` + `claudeRenameHelper` stdin 管道；其中 `RenameClaude` 甚至使用了无界 `bytes.Buffer`。
- **目标设计**
  - 新增 `internal/provider/bounded_writer.go`：
    - `type boundedBuffer struct`（**不嵌入** `bytes.Buffer`，仅暴露 `Write([]byte) (int, error)`、`Bytes() []byte`、`String() string`，从类型系统上杜绝 `io.ReaderFrom` 绕过）。
    - `newBoundedBuffer(limit int, overflowMsg string) *boundedBuffer`。
  - 在 `internal/provider/claude_rename.go`（或新文件 `claude_sdk_helper.go`）抽象统一执行器：
    - `runClaudeHelper(ctx context.Context, lookPath func(string) (string, error), timeout time.Duration, payload any, stdoutLimit, stderrLimit int, out any) (stderrText string, err error)`。
    - `RenameClaude`、`DeleteClaude`、`ReadClaudeReviewText` 各自只保留参数校验、payload 构造、结果断言与中文错误包装。
- **允许修改范围**
  - 新增：`internal/provider/bounded_writer.go`、`internal/provider/bounded_writer_test.go`
  - 修改：`internal/provider/claude_rename.go`、`internal/provider/claude_review_text.go`、`internal/provider/native_delete.go`、`internal/provider/review_models.go`
- **验收与测试**
  - 新增确定性单测验证 `boundedBuffer` 无法被 `io.Copy` 通过 `ReaderFrom` 绕过限额、精确触发自定义错误文案。
  - `go test -race ./internal/provider`（重点覆盖 `rename_test.go`、`native_delete_*_test.go`、`review_models_test.go`）。

---

### Task 1.3：统一 Codex JSON-RPC 短连接初始化握手

- **问题与现状**
  - 7 处代码重复实现“打开连接 → 建立 `rpcSession` → 调用 `initialize` → 写 `{"method":"initialized"}\n`”：
    1. `codexrpc.go:listSessionHistory`
    2. `codexrpc.go:Rename`
    3. `codex_quota.go:accountQuota`
    4. `codex_reset_credits.go:RedeemResetCredit`
    5. `native_delete.go:DeleteNativeSession`
    6. `review_models.go:ListReviewModels`
    7. `codex_reference_history.go:ReadConversation`
    （以及长连接监听 `codex_history_events.go:readCodexHistoryEvents` 的握手部分）。
  - `clientInfo.name` 存在 4 种写法，且 `codex_quota.go` / `codex_reset_credits.go` / `codexrpc.go` 使用了不丢弃空闲通知的 `newRPCSession`，而 `native_delete.go` / `review_models.go` 使用 `newMetadataRPCSession`。
- **目标设计**
  - 在 `internal/provider/codexrpc.go` 抽取两个清晰原语：
    - `initializeCodexRPC(ctx context.Context, conn io.ReadWriteCloser, rpc *rpcSession, clientName string) error`：统一 `initialize` 请求与 `{"method":"initialized"}\n` 发送。
    - `(c *CodexRPC) withSession(parent context.Context, timeout time.Duration, clientName string, dropNotifications bool, fn func(context.Context, *rpcSession) error) error`：统一超时创建、`c.Open(ctx)`、`defer conn.Close()` 与握手。
  - 明确语义边界：
    - 全部一次性元数据请求（`listSessionHistory`、`Rename`、`accountQuota`、`RedeemResetCredit`、`DeleteNativeSession`、`ListReviewModels`、`ReadConversation`）通过 `withSession` 执行；保持 `codex_reset_credits.go` 独立的中文错误映射（连接失败/初始化失败分清文案）。
    - 长连接事件监听（`readCodexHistoryEvents`）继续保留 `newRPCSession`（接收无 ID 通知）并复用 `initializeCodexRPC`。
    - 先保留现有测试中对 `clientInfo.name` 的兼容性，避免无谓破坏 fake RPC 断言；如测试不依赖具体 name 再统一为 `"TheOne"`。
- **允许修改范围**
  - 修改：`internal/provider/codexrpc.go`、`internal/provider/codex_quota.go`、`internal/provider/codex_reset_credits.go`、`internal/provider/native_delete.go`、`internal/provider/review_models.go`、`internal/provider/codex_reference_history.go`、`internal/provider/codex_history_events.go`
- **验收与测试**
  - `go test -race ./internal/provider`
  - `go vet ./internal/provider`

---

### Task 1.4：统一 `internal/state` JSON 文档事务与锁行为

- **问题与现状**
  - `favorites.json`、`projects.json`、`preferences.json`、`notification.json`、`reviews.json`、`file-tasks.json`、`codex-native-tools.json` 重复编写 `s.mu.Lock() -> withDocumentLock -> load -> mutate -> json.Marshal -> atomicWrite`。
  - `withProjectsFileLock`（`state.go`）与 `withDocumentLock`（`preferences.go`）语义不一致：前者少了 `os.MkdirAll(s.dir, 0o700)`，后者忽略了 `release()` 返回错误；底层跨进程锁函数仍沿用历史命名 `lockProjectsFile`。
  - `preferences.go:44` 在每次调用 `normalizePreference("session-provider-filter", ...)` 时重复执行 `regexp.MustCompile`。
- **目标设计**
  - 新增 `internal/state/document.go`：
    - 将 `lockProjectsFile` 内部重命名为 `lockDocumentFile`（跨 `project_lock_*.go` 保持同包非导出）。
    - 统一 `withDocumentLock(name string, fn func() error) error`：确保 `MkdirAll`、执行 `fn`、在 `result == nil` 时返回 `release()` 错误。
    - 提供泛型辅助 `mutateJSONDocument[T any](s *Store, lockFile, dataFile string, loadLocked func() (T, error), fn func(*T) (bool, error)) error`（以及无条件写盘便捷包装），供所有 JSON 文档复用。
  - 将 `preferences.go` 中的 provider ID 正则提升为包级变量 `providerFilterIDPattern`。
  - **保持** `Store.mu` 现有单锁语义与全部公开方法签名不变，不引入多锁死锁风险。
- **允许修改范围**
  - 新增：`internal/state/document.go`
  - 修改：`internal/state/state.go`、`internal/state/preferences.go`、`internal/state/notification.go`、`internal/state/reviews.go`、`internal/state/file_tasks.go`、`internal/state/codex_native_tools.go`、`internal/state/project_lock_windows.go`、`internal/state/project_lock_other.go`
- **验收与测试**
  - `go test -race ./internal/state ./internal/app`
  - 检查所有“缺失文件返回默认 / 损坏文件不静默覆盖 / 多实例并发更新”测试全绿。

---

### Task 1.5：`internal/app` 审核重复读盘清理、文件工具复用与旧队列按需唤醒

- **问题与现状**
  - `GetReviewFeedbackView`、`SaveReviewFeedbackFile`、`GetReviewDeleteInfo`、`CheckReviewDeletion`、`reviewContinuationRecord`、`processReviewFeedbackLocked` 在单次调用中重复读取 `reviews.json` 两次甚至按循环次数反复读盘。
  - `runReviewFeedback`（`review_workflow.go`）每 1 秒拿 `reviewWorkflowMu` + 跨进程 `.review-dispatch.lock` + 读 `reviews.json`，即使根本没有旧队列的 `queued` 记录也在持续磁盘/锁空转。
  - `ChooseReviewArtifact` 直接调 `runtime.OpenFileDialog`（绕过了测试可注入的 `a.chooseFileFn`）；`file_tasks.go` 手写了 `bytesContainNUL`。
- **目标设计**
  - 新增包内纯查找 helper `findReviewSession(doc state.ReviewState, id string) (state.ReviewSession, error)`，各方法先读一次 `doc, err := a.store.Reviews()` 后复用同一快照（注意：写操作或重新校验状态仍按需刷新，不缓存跨请求过期数据）。
  - 改造 `runReviewFeedback` 为事件驱动 + 条件轮询：
    - 在 `App`（阶段 2 归入 `reviewService`）增加容量为 1 的唤醒通道 `reviewFeedbackWake chan struct{}`；
    - 启动后先做一次检查，若当前 `doc.Feedback` 无 `stage == "queued"` 记录，则阻塞等待 `<-ctx.Done()` 或 `<-reviewFeedbackWake`（**零磁盘、零文件锁空转**）；
    - `QueueReviewFeedback` 成功后向 `reviewFeedbackWake` 发非阻塞信号；只要仍有 `queued` 任务，维持 1 秒重试节拍，全部处理/取消后自动回到休眠。
  - 统一 `ChooseReviewArtifact` 使用 `a.chooseFileFn`（nil 时回退 `runtime.OpenFileDialog`），并将 `bytesContainNUL` 替换为 `bytes.IndexByte(data, 0) >= 0`。
- **允许修改范围**
  - 修改：`internal/app/app.go`、`internal/app/review_workflow.go`、`internal/app/review_delete.go`、`internal/app/review_continuation.go`、`internal/app/file_tasks.go`
  - 测试：`internal/app/review_workflow_test.go`（新增测试验证“无 queued 时不周期性空转 + 新入队后立即唤醒投递”）
- **验收与测试**
  - `go test -race ./internal/app`

---

### Task 1.6：前端公共 Modal 与表单控件模块（`frontend/src/ui/modal.js`）

- **问题与现状**
  - `reviews/controller.js`、`reviews/feedback.js`、`reviews/deletion.js`、`sessions/file-instructions.js`、`sessions/controller.js`（归档弹窗）五处重复实现相同的遮罩点击关闭、Escape 关闭、Tab/Shift+Tab 焦点循环、`workspaceRoot.inert` 开关、`previousFocus` 保存/归还以及 `makeButton` / `makeField` DOM 工厂。
  - 多个审核控制器代码极度紧凑（单行多语句），可读性与可维护性差。
- **目标设计**
  - 新增 `frontend/src/ui/modal.js`：
    - `createButton(el, text, className, onClick)`、`createField(el, labelText, control)`。
    - `attachModalBehavior({ overlay, dialog, documentRef, workspaceRoot, focusableSelector, onRequestClose })`：统一处理遮罩点击、`Escape` 拦截、`Tab` 焦点循环，返回 `{ open(initialFocus), close({ restoreFocus }), isOpen(), destroy() }`。
    - 支持静态 DOM 弹窗（如 `index.html` 中已有的 `archive-overlay`）与懒创建弹窗（审核 4 个弹窗）两种挂载方式。
  - 逐一替换上述 5 处重复实现，**严格保留**各自已有语义（如 `busy` 时禁止关闭、复审确认面板按“返回”时恢复父弹窗的 `inert` 与焦点）。
- **允许修改范围**
  - 新增：`frontend/src/ui/modal.js`、`frontend/test/modal-ui.test.js`
  - 修改：`frontend/src/reviews/controller.js`、`frontend/src/reviews/feedback.js`、`frontend/src/reviews/deletion.js`、`frontend/src/sessions/file-instructions.js`、`frontend/src/sessions/controller.js`
- **验收与测试**
  - `cd frontend; npm test`（覆盖 `review-controller.test.js`、`review-feedback.test.js`、`review-deletion.test.js`、`file-instructions.test.js`、`session-controller.test.js`、`modal-ui.test.js`）
  - `cd frontend; npm run build`

---

### Task 1.7：前端会话身份/存活查询与投递历史渲染共用

- **问题与现状**
  - `realToNew / newToReal / closedTokens / terminals` 的归属与存活判断在 `sessions/controller.js`、`reviews/controller.js`、`app/bootstrap.js` 各自重写。
  - `reviews/feedback.js`（L107, L134）和 `reviews/controller.js`（L162-163, L174）直接按 `codex:` / `antigravity:` 字符串前缀猜测 provider（违背“前端不解析内部键”约定）。
  - `reviews/feedback.js` 与 `sessions/file-instructions.js` 重复定义投递阶段标签表与 `.review-feedback-record` 列表渲染。
  - `app/bootstrap.js` 中 `terminal.onActivate` 与 `panes.onFocus` 回调体完全重复。
- **目标设计**
  - 新增 `frontend/src/sessions/identity.js`：
    - `isLiveTerminal(state, token)`：统一检查 `terminals.get(token)` 非空、未 `exited`、未在 `closedTokens`。
    - `resolveLiveSessionToken(state, sessionId, preferredToken)`：校验归属关系（防止已 `/new` 切换的终端被误命中），返回存活 token 或 `null`。
    - `providerForSession(state, id, fallback)`：优先查 `state.sessionProviders.get(id)`，仅在历史记录或后端字段显式提供 `provider` 时使用；同时在 `ReviewFeedbackView.Review` 或调用处透传结构化 `parentProvider`（如果后端 `state.ReviewSession` 不改 schema，可通过 `state.sessionProviders` 优先 + 集中化 fallback helper 收口到唯一一处，禁止业务代码散落 `startsWith('codex:')`）。
  - 新增 `frontend/src/ui/delivery-history.js`：统一阶段标签映射与记录行渲染。
  - 在 `frontend/src/app/bootstrap.js` 提取 `syncActiveSession(token)` 复用 `onActivate` 和 `onFocus`。
- **允许修改范围**
  - 新增：`frontend/src/sessions/identity.js`、`frontend/src/ui/delivery-history.js`、`frontend/test/session-identity.test.js`
  - 修改：`frontend/src/app/bootstrap.js`、`frontend/src/reviews/controller.js`、`frontend/src/reviews/feedback.js`、`frontend/src/sessions/file-instructions.js`、`frontend/src/sessions/controller.js`
- **验收与测试**
  - `cd frontend; npm test`
  - `cd frontend; npm run build`

---

## 5. 阶段 2：核心上帝文件与上帝对象拆分

### Task 2.1：拆分前端 `frontend/src/sessions/controller.js`（1547 行 → 6 个协作者模块）

- **问题与现状**
  - `frontend/src/sessions/controller.js` 当前 1547 行，单一闭包维护 ~35 个可变状态，耦合 7 个子领域；任何局部改动都容易误伤请求代次（`requestGeneration` / `filterGeneration` / `adoptionGeneration`）或初始化恢复时序。
- **目标模块划分**

| 模块文件 | 独占状态 | 核心职责 |
| --- | --- | --- |
| `sessions/history.js` | `historyByProvider`、`historyReadAt`、`historyWarningsByProvider`、`pendingHistoryRefresh`、`activeHistoryLoads`、`requestGeneration`、`filterGeneration`、`historyLoading`、`sessionsLoaded`、`lastListSignature` | 来源筛选按钮与持久化、按 provider 并发/渐进读取（`readHistory` / `loadHistorySnapshot`）、定时对账（5s/30s）、窗口回焦补刷（10s）、历史变更事件合并刷新队列、告警条 UI |
| `sessions/identities.js` | `pendingAdoptions`、`adoptionInFlight`、`adoptionGeneration`、`nativeSessions`、`antigravityAliases`、`latestAgentIdentities`、`identitiesEnabled`、`deletedReviewTargets` | Claude FIFO 新会话配对与串行 `AdoptSession` 队列、Codex 原生身份提升/未保存等待行切换、Antigravity 状态标题与本地别名同步、删除审核后的前端缓存清理 |
| `sessions/projects.js` | `addProjectBound` | 加载导入目录与收藏、目录选择器导入、收藏切换、移除项目、打开系统文件夹 |
| `sessions/archive.js` | `archiveByProvider`、`hiddenOpen`、`hiddenRequestGeneration`、`lastArchiveSignature` | 归档缓存与数量徽标、归档弹窗（复用 Task 1.6 `modal.js`）、搜索筛选与取消归档恢复 |
| `sessions/restore.js` | `initializationRun`、`restoringIDs`、`activeRestoreTokens` | `initialize()` 启动编排、读取待恢复 refs、Antigravity `BeginSessionRestore / RestoreSession / EndSessionRestore` 凭据生命周期管理、空闲窗格分配与首个可见窗格自动聚焦 |
| `sessions/controller.js`（瘦身至 ~300 行） | `providers`、`searchQuery`、`openedOnly`、`newCounter`、`newLaunchInFlight`、`contextMenu` | 组装上述 5 个子模块、计算 `navigationSessions()`、渲染导航树/空态/折叠/眼睛按钮/右键菜单、处理 `openFromList` / `startNew` / `openReviewSession` / `closeRealSession` / `renameSession` / `deleteSession` 与统一 `start()` / `stop()` |

- **实施约束**
  - `createSessionController(deps)` 的入参、返回值方法集与行为语义 **100% 保持不变**，确保现有 `frontend/test/session-controller.test.js`（2664 行）不做适配修改即全量通过。
  - 各子模块之间**不循环依赖**：统一通过显式回调/只读 getter 在 `sessions/controller.js` 内接线；`stop()` 按固定顺序递增代次并清理所有子模块定时器和在途 restore tokens。
  - 拆分策略建议分 2 个小提交/子步完成（先抽 `projects.js` + `archive.js` + `identities.js`，再抽 `history.js` + `restore.js`），控制每次评审 diff 规模。
- **允许修改范围**
  - 新增：`frontend/src/sessions/history.js`、`frontend/src/sessions/identities.js`、`frontend/src/sessions/projects.js`、`frontend/src/sessions/archive.js`、`frontend/src/sessions/restore.js` 及对应精简单元测试
  - 修改：`frontend/src/sessions/controller.js`
- **验收与测试**
  - `cd frontend; node --check src/sessions/*.js`
  - `cd frontend; npm test`
  - `cd frontend; npm run build`

---

### Task 2.2：后端 `internal/app` 领域协作者化（保持 `App` 为薄 Wails 门面）

- **问题与现状**
  - `internal/app/app.go` 中的 `App` 结构体平铺了 46 个字段、10 把 `sync.Mutex` 与 2 个 `sync.Map`，跨越 26 个非测试文件，锁归属与锁序只能靠注释和经验维持。
  - `startAgentPTYWithReview`（`providers.go`）与 `startAntigravityPTYWithReview`（`agent_launch.go`）重复处理停机校验、删除阻断、命令渲染和失败资源回收。
- **目标结构拆分（保留在 `package app` 内部，零破坏 Wails 绑定与单测访问）**

| 内部协作者结构体 | 接管的原 `App` 字段与锁 | 职责 |
| --- | --- | --- |
| `lifecycleCoordinator` | `lifecycleMu`、`ctx`、`cancelLifecycle`、`lifecycleID`、`stopping`、`stoppingDone`、`watcher`、`completionBadge` | 生命周期 generation 管理、`claimStop` / `claimShutdownStop` / `completeStop`、`runtimeContext()` |
| `restoreCoordinator` | `restoreMu`、`restoreBatches`、`startupSaved*`、`startupClosedIDs`、`startupStartedIDs` | 启动恢复原始集合捕获、Antigravity 批量恢复凭据租约、撤销与退出 carry 计算 |
| `launchCoordinator` | `launchMu`、`agentLaunchMu`、`agentLaunches`、`startPTYFn` | 统一普通/审核/Antigravity PTY 启停串行化、待启动取消与 `commitAgentLaunch`、`killAgentRuntime` |
| `adoptionTracker` | `adoptionMu`、`pendingAdoptions`、`cancelledAdoptions` | Claude `AdoptSession` 在途登记、取消标记与退出快照合并 ID 计算 |
| `reviewCoordinator` | `reviewDeleteMu`、`reviewCloseTasks`、`reviewWorkflowMu`、`reviewFeedbackWake` | 审核启动/模型/报告捕获/反馈/复审材料/原生删除与终端认领关闭 |
| `fileTaskCoordinator` | `fileTasksMu`、`fileTaskTargets`、`chooseFileFn` | 文件指令准备、发送、回执检查与内存 ticket 维护 |
| `historyNotifier` | `statusChanged`、`historyChanged`、`dirtyHistoryProviders` | Provider 状态与历史变更的合并通道派发 |

- **关键锁序文档化**
  - 在 `internal/app/app.go` 顶部集中声明全部协作者间的**全局锁偏序**：
    1. `launchCoordinator.launchMu` → `launchCoordinator.agentLaunchMu` → `lifecycleCoordinator.mu` / `restoreCoordinator.mu` / `adoptionTracker.mu`
    2. 外部 I/O（ACP 历史查询、原生删除、通知程序执行、PTY `Close` 清理）一律在全局锁外执行。
- **允许修改范围**
  - 修改：`internal/app/*.go`（仅重构结构归属与内部方法接收者，不改变导出方法与 JSON DTO）
  - 测试：运行全量 `internal/app` 单测（含依赖包内字段的测试按新字段路径最小同步，不削弱任何断言）。
- **验收与测试**
  - `go test -race ./internal/app`
  - `go vet ./internal/app`
  - `cd frontend; node --test test/backend-bindings.test.js`

---

### Task 2.3：下沉审核安全文件系统模块至 `internal/reviewfs`

- **问题与现状**
  - `internal/app/review_paths.go`（138 行）和 `internal/app/review_directory_windows.go`（120 行）是纯底层 Windows 安全文件系统操作（逐级相对目录 handle 打开、拒绝重解析点/junction 重定向、卷序列号与 FileID 核对、原子/独占读写），完全不依赖 Wails 或 `App`，放在 `internal/app` 中拉高了应用层的系统调用噪音。
- **目标设计**
  - 新增 `internal/reviewfs` 包：
    - `paths.go`：项目审核文件路径校验与拼接（`.theone/reviews/<reviewID>/<name>`）、独占/校验写入与读取。
    - `directory_windows.go` / `directory_other.go`：安全目录句柄（`Dir`）、`Open`、`CheckLocation`、`OpenFile`、`Close`。
    - `reviewfs_test.go`：迁入并补充 symlink/junction 拒绝、改名检测、BOM 去除与哈希一致性单测。
  - `internal/app` 的 `review_workflow.go`、`reviews.go`、`review_continuation.go` 仅调用 `reviewfs` 暴露的高层函数。
- **允许修改范围**
  - 新增：`internal/reviewfs/*`
  - 修改：`internal/app/reviews.go`、`internal/app/review_workflow.go`、`internal/app/review_continuation.go`
  - 移除：`internal/app/review_paths.go`、`internal/app/review_directory_windows.go`
- **验收与测试**
  - `go test -race ./internal/reviewfs ./internal/app`
  - `go vet ./...`

---

## 6. 阶段 3：包级架构治理与可选瘦身

### Task 3.1：拆分 `internal/provider`（48 个非测试文件）为领域子包

- **问题与现状**
  - `internal/provider` 目前平铺 48 个非测试 `.go` 文件（含测试 92 个文件）和 2 个嵌入式 `.cjs` 文件，所有 provider 的内部私有类型、辅助函数、锁字段共享同一命名空间；像 `file_input.go`、`file_receipt.go`、`file_process_windows.go` 仅服务于 Antigravity 却使用了通用文件名。
- **目标包结构与文件归属**

| 目标包 | 职责与归属文件 |
| --- | --- |
| `internal/provider`（核心契约包） | `provider.go`（核心接口、`ID`、`SessionRef`、`EncodeKey`/`DecodeKey`、`ValidateTitle`、`Registry`）、`quota.go`（`QuotaProvider`、`QuotaSnapshot`、`QuotaCache`）、`reset_credits.go`（`ResetCreditService`）、`native_delete.go`（仅保留 `NativeDeleteCapability`、`NativeDeletionProvider` 接口）、`review_models.go`（仅保留 `ReviewModel`、`ReviewModelSource`）、`review_messages.go`（仅保留 `ReviewText`、`ReviewTextSource`、`ReviewMessageSender`、`ReviewResumeVerifier`）、`review_launch.go` + `review_launch_windows.go`、`startup_restore.go`（仅保留 `StartupHistory`、`StartupHistoryProvider` 接口）、`runtime_close.go`（仅保留 `RuntimeCloseClaimer` 接口）、`bounded_writer.go` |
| `internal/provider/rpc` | 从 `codexrpc.go` 与 `antigravity_shared.go` 抽出的通用 stdio/WebSocket JSON-RPC 传输原语：`ProcessConn`（含 `Close` 与 `Abort`）、`Session`（支持普通流与 metadata 丢弃通知模式）、`Message`、`Read` |
| `internal/provider/claude` | `claude.go`（`Adapter`）、`claude_rename.go`、`claude_review_text.go`、`claude_delete.go`（从 `native_delete.go` 迁出）、`claude_models.go`（从 `review_models.go` 迁出）、`claude_quota.go`、`claude_rename_helper.cjs`、`claude_quota_helper.cjs` |
| `internal/provider/antigravity` | `antigravity.go`（`Adapter` + `HelperFlag` + `WriteSnapshot`）、`shared_acp.go`、`acp.go`、`history.go`、`quota.go`、`restore.go`、`startup_restore.go`、`review_text.go`、`review_models.go`、`native_delete.go`、`runtime_close.go`、`snapshot_windows.go`/`snapshot_other.go`、`file_input.go`、`file_receipt.go`、`file_process_windows.go` |
| `internal/provider/codex` | `adapter.go`（原 `codex.go`）、`live.go`、`shared_owner.go`、`shared_live.go`、`shared_process*.go`、`relay.go`、`relay_rpc.go`、`rpc.go`、`quota.go`、`reset_credits.go`、`native_tools.go`、`native_catalog.go`、`references.go`、`reference_history.go`、`history_events.go`、`environment.go`、`review_models.go`、`review_messages.go`、`native_delete.go`、`runtime_close.go` |

- **渐进拆分顺序（严禁一次性 90 文件大爆炸迁移）**
  - **Sub-step 3.1a**：先抽 `internal/provider/rpc`，让 `codexrpc.go` 和 `antigravity_acp.go`/`antigravity_shared.go` 切换引用并全量回归。
  - **Sub-step 3.1b**：迁出 `internal/provider/claude`（含两个 `.cjs` embed 与 Claude 单测），更新 `internal/app/providers.go` 注册接线。
  - **Sub-step 3.1c**：迁出 `internal/provider/antigravity`（含 `file_input`/`file_receipt`/`file_process_windows`），同步更新 `main.go`（`antigravity.HelperFlag` / `antigravity.WriteSnapshot`）与 `internal/app` 接线。
  - **Sub-step 3.1d**：迁出 `internal/provider/codex`（注意解除 `LaunchSpec` 里目前私有字段 `rpc *codexRelay`、`shared *sharedCodexInstance`：改为在 `codex` 包内部私有结构传递，不污染公开 `provider.LaunchSpec`！）。
- **关键收益细节**
  - 消除 `provider.LaunchSpec` 暴露内部字段 `rpc` / `shared` 的抽象泄漏。
  - 每个 provider 的单元测试、integration 测试与代码一一收拢在独立目录，新人定位问题成本大幅下降。
- **验收与测试**
  - 每个 sub-step 完成后立即执行：`go test -race ./...`、`go vet ./...`、`go build -tags "webview2 production" -o .codex-build/TheOne-stage3.exe .`
  - 如有本机 CLI 环境，补跑：`go test -tags integration ./internal/provider/...`

---

### Task 3.2：解耦 `internal/terminal` 对 `internal/provider` / `internal/session` 的反向依赖

- **问题与现状**
  - `internal/terminal/manager.go` 定位是“不依赖上层的 ConPTY 进程边界”，目前却 import 了 `internal/provider` 与 `internal/session`，并直接暴露 `BindCodexSession`、`UnbindCodexSession`、`ConfirmClaudeSession`、`Adopt` 等强绑定具体 Agent 的方法，且 `exitIDsLocked` 硬编码了 `new-antigravity-`、`new-codex-`、`codex:` 等业务前缀规则。
- **目标设计**
  - 在 `internal/terminal` 抽象出与具体 Agent 无关的身份绑定原语：
    - `BindIdentity(token, canonicalID string, replace bool) error`（`Adopt`、`BindCodexSession`、`ConfirmClaudeSession` 的校验逻辑上移至 `internal/app`）。
    - `UnbindIdentity(token string) error`（替代 `UnbindCodexSession`）。
    - 退出快照合并：`CloseAllOptions{Pending, Forget []string, ExtraBindings map[string]string, SaveFirst bool, CaptureExtra func() (map[string]string, func(bool))}`；其中 `ExtraBindings` 的 token/key 合法性由调用方（`internal/app`）在构造时通过 `provider.DecodeKey` 校验完毕后传入，`terminal.Manager` 只负责按 `token -> key` 原子合并、排重与持久化。
  - 移除 `internal/terminal` 对 `internal/provider` 和 `internal/session` 的全部 import（仅保留标准库与 `conpty`）。
- **允许修改范围**
  - 修改：`internal/terminal/manager.go`、`internal/terminal/manager_test.go`、`internal/app/providers.go`、`internal/app/sessions.go`、`internal/app/reviews.go`、`internal/app/update.go`
- **验收与测试**
  - 验证 `go list -f '{{.Imports}}' ./internal/terminal` 不包含 `internal/provider` 与 `internal/session`。
  - `go test -race ./internal/terminal ./internal/app`
  - 重点回归 `internal/app/startup_restore_test.go`、`internal/app/codex_live_test.go`、`internal/app/antigravity_test.go`。

---

### Task 3.3（可选，需确认）：合并 Claude SDK 构建脚本与单 Bundle 瘦身

- **问题与现状**
  - `frontend/scripts/build-claude-helper.js` 与 `build-claude-quota.js` 重复采集依赖许可证并调用 esbuild，同时将同一版 `@anthropic-ai/claude-agent-sdk` 打包两次，导致仓库与 exe 内嵌了两份 ~1 MB 文件（合计 2.32 MB）。
- **可选方案**
  - **保守版（零运行时风险）**：保留两份 `.cjs`，仅抽取共用脚本 `frontend/scripts/lib/bundle-claude-sdk.js` 消除构建脚本重复。
  - **瘦身版（减重 ~1 MB）**：合并为单一 `claude_sdk_helper.cjs`，通过模式参数分发 `rename / delete / read`（stdin 传脚本）与 `quota`（落临时文件 + stdin `"start\n"` gate + Job Object），同步合并第三方声明文件。
- **验收与测试**
  - `cd frontend; npm run build; npm test`
  - `go test ./internal/provider/...`
  - 对比构建产物 `TheOne-dev.exe` 大小与 `docs/claude-*-third-party-notices.txt`。

---

### Task 3.4（可选，需确认）：遗留兼容接口与 `menus.css` 拆分

- **待评估项**
  1. **Go 内部死/仅单测函数**：`internal/app/app.go` 中的 `claudeCmd(sessionID)` 当前仅被 `app_test.go` 直接调用，可评估改测 `providerCommand` 后移除。
  2. **旧 Wails 兼容绑定**：`SetCompletionBadge`、`ListSessions`、`ListHiddenSessions`、`GetOpenSessions`、`StartNew`。因为前端和 `backend-bindings.test.js` 仍显式守护这 5 个绑定（且旧测试广泛调用 `GetOpenSessions` / `ListSessions`），**默认建议保留**，仅在明确接受更新 `backend-bindings.test.js` 与相关单测时再清理。
  3. **样式模块化**：将 `frontend/src/styles/menus.css`（716 行）拆为 `dialogs.css`（审核/文件指令/归档弹窗与 Toast）+ `settings.css`（设置弹窗、更新卡片、通知表单），同步更新 `style.css` 和 `frontend/test/css-architecture.test.js` 的导入列表断言。

---

## 7. 全流程测试与验收矩阵

每个子任务（Task）完成后，必须通过对应层级的验证，并更新 [maintenance.md](maintenance.md) 中已变化的目录/边界说明：

### 常规验证（每步必跑）

```powershell
# 1. Go 格式化与静态检查（仅针对修改过的 Go 文件运行 gofmt）
gofmt -l <modified-go-files>
go vet ./...
go test ./...
go test -race ./internal/state ./internal/terminal ./internal/notify ./internal/app ./internal/provider/...

# 2. 前端语法、单测与构建
cd frontend
npm test
npm run build
cd ..

# 3. 格式与换行检查（严禁整文件 CRLF 噪声）
git diff --check
```

### 阶段里程碑验证（每阶段末必跑）

```powershell
New-Item -ItemType Directory -Force .codex-build | Out-Null
go build -buildvcs=false -tags "webview2 production" `
  -ldflags "-s -w -H windowsgui -X github.com/gp-alex-chen/claude-session-manager/internal/app.Version=refactor-check" `
  -o .codex-build/TheOne-refactor-check.exe .
# 检查文件存在、非零大小、PE 头前两字节为 MZ（0x4D 0x5A）
$bytes = [System.IO.File]::ReadAllBytes(".codex-build/TheOne-refactor-check.exe")
"{0} bytes, MZ={1}" -f $bytes.Length, ($bytes[0] -eq 0x4D -and $bytes[1] -eq 0x5A)
```

### 按改动范围加跑的集成测试（本机具备条件时）

- 改动 `internal/winproc` / `internal/provider/claude`：`go test -tags integration ./internal/provider/... -run TestQuotaHelperWindowsProcessLifecycleIntegration -v`
- 改动 `internal/terminal`：`go test -tags integration ./internal/terminal -v`
- 改动 `internal/provider/codex`：`go test -tags integration ./internal/provider/... -run 'TestCodex' -v`
- 改动 `internal/provider/antigravity`：`go test -tags integration ./internal/provider/... -run 'TestAntigravity' -v`
- 改动 `internal/app` 审核启动：`go test -tags integration ./internal/app -run 'TestReview' -v`

> 所有未实际执行的真实桌面 GUI、真实 Claude/Codex/Antigravity CLI 或真机 ConPTY 验证，必须在每步汇报中明确标注。

---

## 8. 风险登记表与待确认事项

### 主要风险与缓解措施

| 风险 | 影响阶段 | 缓解措施 |
| --- | --- | --- |
| 抽取 `internal/winproc` 改变子进程取消或句柄关闭时序导致孤儿进程 | 阶段 1 (1.1) | 保持 Job 绑定在 `CREATE_SUSPENDED` 恢复之前完成，Claude quota 保留 `stdin` gate；单测 + Windows 生命周期集成测试验证 |
| 改造 `runReviewFeedback` 为事件唤醒后，跨进程或重启遗留的 `queued` 记录未触发 | 阶段 1 (1.5) | 应用启动 `startup` 立即触发一次扫描；有 `queued` 时保持定时检查直至清空，再休眠；补确定性测试 |
| 拆分 `sessions/controller.js` 破坏代次失效逻辑（切换筛选/stop 后迟到响应回写） | 阶段 2 (2.1) | 代次查询通过统一 `isCurrent()` 闭包传入子模块；保持 2664 行既有测试零修改通过，并分两步渐进拆分 |
| `internal/app` 协作者化破坏隐式锁序 | 阶段 2 (2.2) | 在 `app.go` 显式列出锁偏序，保持锁外做 I/O，全程跑 `go test -race ./internal/app` |
| `internal/provider` 拆包导致循环依赖或测试大面积断裂 | 阶段 3 (3.1) | 严格按 `rpc -> claude -> antigravity -> codex` 四小步迁移，消除 `LaunchSpec` 中的 Codex 私有字段泄漏 |

### 进入实施前建议确认的 3 个选项

1. **Task 3.3（Claude SDK bundle）**：倾向“仅合并构建脚本（保守）”还是“合并为单 `.cjs` 减重 ~1 MB（瘦身）”？
2. **Task 3.4（遗留兼容项与 CSS）**：旧 Wails 兼容方法（`SetCompletionBadge`、`ListSessions` 等）与 `menus.css` 拆分是否纳入本轮，还是暂时保留不动？
3. **分支与提交策略**：是否从当前 `main`（`4739659`）新建重构分支按每个 Task 独立验证后再由你决定何时提交？

---

## 9. 实施审核记录与待修复问题（2026-12-10）

审核范围：基线 `main` / `4739659` 之上当前工作区中的阶段 1–3 实施代码（只读审核，未改动源码）。

### 9.1 阶段完成度结论

- **已完成且通过审核**：Task `1.1`、`1.2`、`1.3`、`1.4`、`1.5`（额外补齐 Windows `ReadDirectoryChanges` 跨进程目录监听 `internal/state/review_watch_windows.go`）、`1.6`、`2.1`、`2.2`、`2.3`、`3.1`、`3.2`。
- **有条件通过（含小遗漏待修）**：Task `1.7`（见下方 `R-1`、`R-2`）。
- **按约保留未实施（需确认）**：可选任务 Task `3.3`（仅同步更新了 `.cjs` 输出路径）、Task `3.4`（旧 Wails 兼容绑定与 `menus.css` 均未动）。
- **备注**：Task `2.1` 拆分后 `frontend/src/sessions/controller.js` 从 1547 行降至 642 行（略高于初版估算的 ~300 行），主要保留了导航动作、右键菜单与眼睛按钮编排，职责边界清晰，无需继续强拆。

### 9.2 待修复与收尾问题清单

| 编号 | 级别 | 关联任务 | 位置 | 问题描述 | 修复 / 收尾要求 | 验收标准 |
| --- | --- | --- | --- | --- | --- | --- |
| **R-1** | 必改（遗漏） | Task 1.7 | `frontend/src/reviews/hierarchy.js:26` | 仍保留业务层手写前缀判断 `rec.parentId.startsWith('codex:') ? 'codex' : rec.parentId.startsWith('antigravity:') ? 'antigravity' : 'claude'`，未收口到共享身份查询边界。 | 引入并调用 `providerForSession(state, rec.parentId, original?.provider)`，消除业务层对内部键前缀的硬编码。 | `frontend/src/reviews/` 下不再出现 `startsWith('codex:')` / `startsWith('antigravity:')`；`frontend/test/review-hierarchy.test.js` 补测结构化 `state.sessionProviders` 与旧记录兼容路径且 `npm test` 全绿。 |
| **R-2** | 建议改（易误用） | Task 1.7 | `frontend/src/sessions/identity.js:26-34`、`frontend/src/sessions/history.js:74`、`frontend/src/sessions/restore.js:12` | `providerForSession(state, id, fallback)` 的第三参数实际优先于 `codex:` / `antigravity:` 兼容前缀（调用 `providerForSession(state, 'codex:x', 'claude')` 会直接返回 `'claude'`），命名为 `fallback` 容易误导后续调用者。 | 将第三参数语义与命名明确化：改为 `explicitProvider`（仅在调用方持有显式结构化 provider 时传入），或拆分为 `(state, id, { explicit, defaultProvider })`；明确 `history.js` / `restore.js` 保留旧行为的意图，并同步更新 `frontend/test/session-identity.test.js`。 | 参数命名与注释和实际优先级完全一致；`frontend/test/session-identity.test.js` 及全量 `npm test` 通过。 |
| **R-3** | 必做（收尾验证） | 阶段 3 / 里程碑 | `frontend/package.json`、`internal/provider/claude/claude_*_helper.cjs`、`.codex-build/` | 尚未在当前工作区完成端到端前端打包与 Windows 生产链接验证。 | 执行 `cd frontend; npm run build` 及第 7 节规定的 `GOOS=windows GOARCH=amd64 CGO_ENABLED=0` + `-tags "webview2 production"` 生产构建；核验产物存在、非零大小、PE 头 `MZ` 及 SHA256，并确认重新生成的 `claude_*_helper.cjs` 与 `docs/claude-*-third-party-notices.txt` 无意外差异。 | `npm run build` 与 `go build` 均退出 0；`MZ=True`；`git diff` 中 helper 与 notices 变更符合预期。 |
| **R-4** | 必做（提交治理） | 全局 | 当前 `main` 工作区 | 全部 3 个阶段约 200+ 文件改动与 `AGENTS.md`、`docs/modularization-plan.md` 均未切分，集中在 `main` 同一未提交工作区，且尚未在真实环境复核 `-tags integration` 用例。 | 提交前按语义切分提交（例如：规范/工程文档 → 阶段 1 → 阶段 2 → 阶段 3，避免单一巨型 commit）；如本机具备 CLI/ConPTY 环境，按第 7 节补跑关键 `-tags integration` 测试并记录未覆盖项。 | 提交链语义清晰；每个提交可独立编译并通过对应测试。 |

### 9.3 审核实测记录（2026-12-10）

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| `internal/terminal` 依赖隔离 | `go list -f '{{.Imports}}' ./internal/terminal` | 通过（仅标准库 + `conpty`，零 `provider`/`session` 导入） |
| Go 格式校验 | `gofmt -l main.go internal` | 通过（所有修改/新增 Go 文件均已格式化） |
| Go 静态检查 | `go vet ./...`、`go vet -tags "webview2 production" ./...` | 通过（退出 0） |
| Go 全量竞态单测 | `go test -race ./...` | 通过（17 个测试包全部 `ok`） |
| CI debuglog 双标签校验 | `go test -tags "webview2 production" ./internal/agent -run TestDebugLogDefaultBuildDoesNotWrite -count=1` 与 `-tags debuglog` 对照测试 | 通过 |
| 前端全量单测 | `cd frontend; npm test` | 通过（545 / 545 通过，0 失败） |
| 空白/冲突格式检查 | `git diff --check` | 通过（退出 0） |
| 未执行项（待补或明确标注） | `cd frontend; npm run build`、Windows `webview2 production` 完整构建、真实 GUI / 真实 Claude·Codex·Antigravity CLI / 真实 ConPTY / `-tags integration` | 未执行（见 `R-3`、`R-4`） |

### 9.4 后续收尾状态（2026-12-11）

9.1–9.3 节是 12 月 10 日的审核快照，不是当前缺陷列表。R-1、R-2 已随 `ec9baf6` 提交：审核关系使用统一的 provider 查询，`explicitProvider` 与 `inferLegacyKey` 的优先级明确，history/restore 继续保留原有 ID-only 分类语义。

R-3 的前端打包和 Windows 生产构建已在后续主分支工作树复验，R-4 的实现已按语义提交并推送至 `45e397c`，相关测试治理及原生集成夹具分别见 `6df2f49`、`22872ed`、`45e8415`。最新验收结果及未执行范围集中记录在 [协议解耦方案的后续收尾状态](protocol-decoupling-plan.md#84-后续收尾状态2026-12-11)。可选 Task 3.3 / 3.4 仍非本轮交付项，本次未扩充功能范围。
