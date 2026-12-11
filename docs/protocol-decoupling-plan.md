# TheOne Agent 通信协议回调化与事件链路解耦执行方案

创建日期：2026-12-10；最后更新：2026-12-11（保留 Phase 1–3 实施审核记录，追加收尾状态）。
规划基线：`main` / `b63fd4a`（`refactor(terminal): decouple identity binding and exit snapshots`，[modularization-plan.md](modularization-plan.md) 阶段 1–3 及 `R-1`、`R-2` 已合入提交）。

---

## 1. 架构前提、目标与非目标

### 已确认的架构前提

1. **保持原生终端 TUI 形态（ConPTY + `xterm.js`）**：继续直接运行 `claude`、`codex`、`agy` 官方原版交互式 CLI，不转向自绘聊天 UI / 全无头 ACP（控制工程复杂度，同时规避 Claude 个人订阅接入第三方自绘客户端的条款风险）。
2. **保留 Antigravity `statusLine` 官方回调链路**：在不丢失多终端精确绑定 `conversation_id`、审批等待态（`tool_confirmation_pending`）、实时额度（`quota`）与会话级隔离（`--settings`）的前提下，只做宿主侧去轮询与链路解耦（helper 瘦身列为可选阶段 4）。

### 核心目标

按 **Phase 0（分支与工作树基线确认） → Phase 1（后端热路径解耦与统一事件总线） → Phase 2（消除隐性轮询与推送断点） → Phase 3（前端编排与能力描述符收敛）** 四个阶段推进，达成以下改进：

1. 拆解 `App.emitAgentUpdate` / `App.codexStatusLocked` 的多职责与 `launch.mu` 锁内 I/O 耦合，将纯内存状态快照与异步身份/恢复对账彻底分离。
2. 建立后端统一类型化事件流（`provider.Event` / `EventSink`），消除 `agents:update` 第 2 位置参数夹带 `antigravityQuotaRevision` 及 `App` 中的匿名接口断言与 provider 特判分支。
3. 消除高频/隐性轮询与已知推送断点：
   - Codex `thread/tokenUsage/updated` 真正走独立事件推送，不再误触发 `agents:update`，前端停止对 Codex 的 5s 盲轮询；
   - Antigravity 用 Windows `ReadDirectoryChanges` 通用目录监听替代每终端 300ms 磁盘轮询，前端停止对 Antigravity 挂 15 分钟额度轮询定时器；
   - 修复 Claude `agent.Signature` 漏判 `WaitingFor`/`Name`/`BackgroundTasks` 的盲区，并降低历史与用量的盲扫频率；
   - 审核反馈与文件指令回执改为事件推送，取消弹窗默认 2s / 1.5s 轮询。
4. 将前端各 controller 中散落的 provider 硬编码分支收敛到 `provider.Descriptor` 能力字段，并用极简事件总线解耦 `frontend/src/app/bootstrap.js` 的网状闭包互调。

### 非目标

- 不迁移到无头 ACP 自绘聊天/审批界面。
- 不修改任何既有本地 JSON 状态文件位置与 schema（`favorites.json`、`open-sessions.json`、`settings.json`、`projects.json`、`preferences.json`、`reviews.json`、`file-tasks.json`、`notification.json`、`codex-native-tools.json`）。
- 不删除或破坏既有 Wails 导出方法签名（仅允许向后兼容新增 Wails 推送事件及 `provider.Descriptor` 可选 JSON 字段）。
- 不读取、提取或转发任何 Agent 的 OAuth 凭证，不修改第三方 CLI 二进制。
- 不升级 Go/npm 依赖、不改写既有提交历史、不制造整批 CRLF 换行噪声。

---

## 2. 现状基线：协议矩阵与待消除断点

### 2.1 三大 Agent 底层通信与推送现状

| 能力 | Claude | Codex | Antigravity (`agy`) | 现状瓶颈 |
| --- | --- | --- | --- | --- |
| 终端输出 / 退出 | ConPTY 推送 | ConPTY 推送 | ConPTY 推送 | 已全链路推送（`term:data` / `term:exit`） |
| 状态 / 审批 / 完成 | Go 每 1s/2s 轮询 `claude agents --json` | WS 中继实时推送 `thread/status/changed`、`turn/*` | `statusLine` 写 `snapshot.json` → **Go 每终端 300ms 轮询** | AG 后端高频读盘；Claude `Signature` 漏判 `WaitingFor`/`Name` |
| 历史目录 | 按需扫 `~/.claude/projects/**/*.jsonl` | 独立 WS 订阅 `thread/*` + RPC `thread/list` | 复用 `agy acp --stdio`（丢弃通知）+ 10s 缓存 | 前端保留 5s（Claude 配对）/ 30s 全量对账 |
| Token 用量 | 按需扫 JSONL | **WS 中继已实时推送** `thread/tokenUsage/updated` | 不支持 | **Codex 后端有推送但无前端事件**，反误触发 `agents:update`；前端每 5s 轮询 |
| 账户额度 | 按需 Node SDK 子进程 | 短连 WS RPC | 搭车 `statusLine` → 版本号夹带在 `agents:update` | `agents:update` 语义污染；前端 15m 定时器对 AG 未关闭 |
| 审核反馈 / 文件指令回执 | 无自动回执（手动复制） | 经 WS 中继直发 `turn/start` 拿 `turnId` | ConPTY 受控粘贴 + 读 transcript 尾校验 | 后端审核分发已用 OS 目录监听，但无前端事件，弹窗每 2s / 1.5s 轮询 |

### 2.2 现有 Wails 推送事件与前端轮询器清点

- **后端 → 前端 Wails 事件（仅 6 个）**：`term:data`、`term:exit`、`agents:update`（夹带 `antigravityQuotaRevision`）、`sessions:history-changed`、`update:state`、`update:progress`。
- **前端常驻/弹窗定时器（6 处）**：
  1. `frontend/src/agents/controller.js:264`：30s 兜底 `GetAgents`（保留低频兜底即可）；
  2. `frontend/src/usage/controller.js:311`：5s 轮询 `GetUsageSummary`（Codex 应改为推送驱动）；
  3. `frontend/src/quota/controller.js:29`：15 分钟轮询 `GetAccountQuota`（AG 应停用定时轮询）；
  4. `frontend/src/sessions/history.js`：5s Claude 配对 / 30s 全量对账；
  5. `frontend/src/reviews/feedback.js:140`：弹窗打开时 2s 轮询 `GetReviewFeedbackView`；
  6. `frontend/src/sessions/file-instructions.js:138`：弹窗打开时 1.5s 轮询 `ListFileInstructions`。

---

## 3. 红线约束与不可变契约

| 类别 | 不可变契约 | 验证点 |
| --- | --- | --- |
| **全局锁偏序** | 严格保持 `internal/app/app.go` 声明的锁偏序：`launch.mu -> launch.agentMu -> adoptions.mu -> terminal.Manager`、`launch.mu -> lifecycle.mu`、`review.deleteMu -> launch.mu`。**新增硬约束**：`collectProviderStatuses` 为纯内存读取；外部 RPC/读盘/目录扫描一律在 `launch.mu` 外执行 | `go test -race ./internal/app ./internal/terminal ./internal/provider/...` |
| **退出与更新恢复屏障** | `Shutdown` 与 `UpdateToLatest` 必须继续保留同步 `sealProviderRestoration()` + `reconcileRestorableIdentities(ctx, true)` 屏障，在 `finishTerminals` 之前捕获并落盘最终绑定，严禁因异步化丢会话 | 完整覆盖 `shutdown -> persist -> startup -> restore`：`startup_restore_test.go`、`terminal_identity_test.go`、`codex_live_test.go`、`antigravity_test.go` |
| **Windows 目录监听句柄安全** | 抽出的 `internal/winwatch` 必须保持 `runtime.Pinner` + `CancelIoEx` 后等待 `GetOverlappedResult` 回收内核 I/O，严禁在内核仍持有 buffer 时提前返回或释放内存；监听失效时必须有安全降级 | `go test -race ./internal/winwatch ./internal/state ./internal/provider/antigravity` |
| **Wails 绑定与事件契约** | `App` 导出方法与 `frontend/src/api/backend.js` 保持严格一致；`agents:update` 去除第 2 参数夹带时同步更新 `bootstrap.js`、`quota/controller.js` 及全量前端单测 | `cd frontend; npm test`（含 `backend-bindings.test.js`） |
| **测试驱动与隔离纪律** | 每个修复或重构子任务**先补一个在旧实现下失败的确定性测试**，再做最小实现；普通单测严禁使用 `time.Sleep` 或依赖本机真实 CLI / 用户目录 | 每 Task 验收命令 |

---

## 4. 总体执行路线图

```mermaid
flowchart TD
    G0["Phase 0：同步 origin/main、清理未跟踪工作树并建立独立分支"]

    P1["Phase 1：后端热路径解耦与统一事件总线"]
    T11["Task 1.1：拆解 emitAgentUpdate 与 codexStatusLocked"]
    T12["Task 1.2：建立 provider.EventSink 与 App eventDispatcher"]

    P2["Phase 2：消除隐性轮询与修复推送断点"]
    T21["Task 2.1：Codex 用量独立推送，前端按能力停用 5s 轮询"]
    T22["Task 2.2：抽取 internal/winwatch，消除 AG 300ms 与 15m 轮询"]
    T23["Task 2.3：修复 Claude Signature 盲区与目录监听降频"]
    T24["Task 2.4：审核反馈与文件指令回执推送，停用 2s/1.5s 轮询"]

    P3["Phase 3：前端编排解耦与能力描述符收敛"]
    T31["Task 3.1：扩充 provider.Descriptor，清理前端 provider 硬编码"]
    T32["Task 3.2：引入前端轻量事件总线，解耦 bootstrap.js"]

    P4["Phase 4（可选）：Antigravity 独立轻量 Status Helper 瘦身"]

    G0 --> P1 --> T11 --> T12
    T12 --> P2 --> T21 --> T22 --> T23 --> T24
    T24 --> P3 --> T31 --> T32
    T32 -.单独确认后执行.-> P4
```

> 执行原则：强制一任务一验证。Phase 2 中 Task 2.1–2.4 均建立在 Phase 1 的 `EventSink` 与 `eventDispatcher` 之上，按顺序逐个提交验证，避免同时改写多条事件链路引发回归。

---

## 5. 分阶段详细任务书

### Phase 0：分支与工作树基线确认

- **准入检查**
  1. 当前代码基线已包含阶段 1–3 全部重构与 `R-1`/`R-2` 修复（`main` / `b63fd4a`）；当前工作区仅剩 `M AGENTS.md`、`?? docs/modularization-plan.md`、`?? docs/protocol-decoupling-plan.md`。
  2. 开始改代码前，先按用户意图处理或同步上述文档/规范文件并同步 `origin/main`，确认 `git status --short` 为空且无冲突 stash 后，以同步后的 `origin/main` 建立独立分支（默认 `codex/protocol-event-decoupling`）。

---

### Phase 1：后端热路径解耦与统一事件总线

#### Task 1.1：拆解 `emitAgentUpdate` 与 `codexStatusLocked`（状态纯投影 vs 异步恢复对账器）

- **现状问题**
  - `internal/app/providers.go:120-176`（`codexStatusLocked`）与 `providers.go:238-270`（`emitAgentUpdate`）在持有 `a.launch.mu` 期间同时做了 6 件事：读状态快照、调 `confirmClaudeReviewsLocked()`（每次均读 `reviews.json` 甚至扫描 Claude 历史）、调 Codex `RestorableSessions`（可能触发 WS RPC）、写终端持久化绑定与审核绑定、发历史变更信号、读 AG `QuotaRevision()` 并驱动通知源。
  - `GetAgents()`（`providers.go:284-299`）也走 `codexStatusLocked`，导致普通 UI 状态查询会顺带做外部 RPC 和磁盘写入。
- **目标设计**
  1. **状态投影纯化**：新增 `collectNonClaudeStatuses(ctx)` / `statusSnapshot(ctx)`，仅读取各 provider 内存状态快照，**严禁在 `launch.mu` 内触发 `RestorableSessions` 或 `confirmClaudeReviews`**。
  2. **独立对账协作者 `identityReconciler`**（新增 `internal/app/reconcile.go`）：
     - 维护合并唤醒通道 `reconcileWake chan struct{}`，并维护内存级待确认标记（仅当存在未确认的 Claude 审核运行态或未确认的 Codex 运行态时才执行外部查询，彻底避免空闲时每次读 `reviews.json`）。
     - **锁外查、锁内绑**：在 `launch.mu` 之外调用 `source.RestorableSessions(ctx, force)` 与 Claude `source.ListSessions(ctx)`；拿到确认集合后，再短时获取 `launch.mu` 核验终端仍在运行且未切换身份，执行 `BindReviewRuntime`、`BindIdentity`/`UnbindIdentity`，如有新绑定则触发 `HistoryChanged` 与 `StatusChanged`。
     - 提供同步屏障方法 `reconcileRestorableIdentities(ctx context.Context, force bool)`，供 `Shutdown`（`sealProviderRestoration` 后）、`UpdateToLatest` 及 Codex 刚启动后的必要核验使用。
  3. **`GetAgents()` 轻量化**：仅合并当前状态快照并叠加已绑定的 `Restorable` 标记，不再阻塞在外部历史查询上；若发现未确认运行态，非阻塞踢一下 `reconcileWake`。
- **先补确定性测试**
  - 在 `internal/app/reconcile_test.go` 新增测试：
    - 注入会阻塞的 `RestorableSource` stub，验证 `emitAgentUpdate` / `GetAgents` 不会长期霸占 `launch.mu` 阻塞并发终端操作；
    - 验证无 Claude 审核会话时，`emitAgentUpdate` 不再重复读取 `reviews.json`；
    - 验证 `Shutdown` 仍能同步完成 `seal -> reconcile(force=true) -> finishTerminals` 持久化恢复。
- **允许修改范围**
  - 新增：`internal/app/reconcile.go`、`internal/app/reconcile_test.go`
  - 修改：`internal/app/providers.go`、`internal/app/app.go`、`internal/app/reviews.go`、`internal/app/coordinators.go`、`internal/app/terminal_identity_test.go`
- **验收命令**
  - `go test -race ./internal/app`
  - `go vet ./internal/app`

---

#### Task 1.2：定义 `provider.EventSink` 与后端 `eventDispatcher`，统一事件分发与通知桥接

- **现状问题**
  - `internal/app/providers.go:18-65` 给三个 provider 接了 4 套完全不同形态的回调（Claude `Watcher` 双回调、Codex `onChange` + `SetHistoryChanged`、Antigravity `OnChange` + `OnHistoryChanged` + `OnIdentity` + `QuotaRevision()` 匿名接口断言）。
  - `runtime.EventsEmit(ctx, "agents:update", list, antigravityQuotaRevision)`（`providers.go:268`）把额度版本号硬塞进状态事件。
  - `observeNotificationSource` 分别散落在 `app.go:141`（Claude）和 `providers.go:267`（Codex）。
- **目标设计**
  1. **定义统一领域事件**（新增 `internal/provider/events.go`）：
     ```go
     type EventKind string
     const (
         EventStatusChanged   EventKind = "status"
         EventHistoryChanged  EventKind = "history"
         EventUsageChanged    EventKind = "usage"
         EventQuotaChanged    EventKind = "quota"
         EventIdentityObserved EventKind = "identity"
         EventDeliveryChanged EventKind = "delivery"
     )
     type Event struct {
         Kind         EventKind
         Provider     ID
         RuntimeToken string
         SessionID    string
         Revision     uint64
         ReviewID     string
         DeliveryKind string // "review_feedback" | "file_instruction"
     }
     type EventSink func(Event)
     ```
  2. **重构 `historyNotifier` 为 `eventDispatcher`**（`internal/app/events.go` + `coordinators.go`）：
     - 各通道独立合并去重（避免高频事件压爆 WebView）：
       - `EventStatusChanged` → 推送 `agents:update`（仅 1 个参数 `[]agent.AgentInfo`）+ 同步喂给统一 `notificationBridge`；
       - `EventHistoryChanged` → 合并 dirty provider IDs → 推送 `sessions:history-changed`；
       - `EventUsageChanged` → 合并 dirty `(provider, runtimeToken, sessionId)` → 推送 `usage:changed`；
       - `EventQuotaChanged` → 记录每 provider 最新 revision → 推送 `quota:changed`（载荷 `{provider, revision}`）；
       - `EventIdentityObserved` → 驱动 `noteAntigravityReviewIdentity` / `identityReconciler` 唤醒；
       - `EventDeliveryChanged` → 合并推送 `delivery:changed`（载荷 `{kind, targetId, reviewId}`）。
  3. **Provider 接入 `EventSink`**：
     - Codex、Antigravity 支持注入 `EventSink`（旧单测如仍用原构造器，提供薄适配方法平滑过渡或同步更新）；Antigravity 快照更新额度时直接发出 `EventQuotaChanged{Provider: Antigravity, Revision: rev}`，彻底移除 `providers.go` 中的 `interface{ QuotaRevision() uint64 }` 匿名断言。
  4. **前端同步接线**：
     - `frontend/src/app/bootstrap.js` 改为分别订阅 `agents:update`（纯状态列表）与 `quota:changed`（触发 `quotaController.observeQuotaEvent`）；移除 `agents:update` 第 2 参数依赖。
- **先补确定性测试**
  - `internal/app/events_test.go`：测试各 `EventKind` 的合并去重、停机代次保护（旧 lifecycle context 不再发射）、以及 `quota:changed` 独立发射不再依赖 `agents:update`。
  - `frontend/test/quota-controller.test.js`、`frontend/test/bootstrap.test.js`：验证 `quota:changed` 驱动 Antigravity 额度刷新，且 `agents:update` 单参数正常运作。
- **允许修改范围**
  - 新增：`internal/provider/events.go`、`internal/app/events.go`、`internal/app/events_test.go`
  - 修改：`internal/app/app.go`、`internal/app/coordinators.go`、`internal/app/providers.go`、`internal/app/history_events.go`、`internal/app/notification.go`、`internal/provider/codex/*`（仅回调接线）、`internal/provider/antigravity/antigravity.go`、`frontend/src/app/bootstrap.js`、`frontend/src/quota/controller.js` 及对应测试
- **验收命令**
  - `go test -race ./internal/provider/... ./internal/app`
  - `cd frontend; npm test`

---

### Phase 2：消除隐性轮询与修复推送断点

#### Task 2.1：Codex Token 用量走独立推送，前端对推送型 Provider 停用 5s 盲轮询

- **现状问题**
  - `internal/provider/codex/live.go:473-491` 与 `577-598`：`thread/tokenUsage/updated` 把 `changed` 设为 `true`，导致调 `o.owner.notify()` 触发全量 `agents:update`，而前端 `usage/controller.js:311` 仍盲目每 5s 轮询 `GetUsageSummary`。
- **目标设计**
  1. 在 `codex/live.go` 区分 `statusChanged` 与 `usageChanged`：
     - 仅 `thread/status/changed`、`turn/started`、`turn/completed` 与线程身份变更触发 `EventStatusChanged`；
     - `thread/tokenUsage/updated` 仅触发 `EventUsageChanged{Provider: Codex, RuntimeToken: o.token, SessionID: o.id}`，**不再触发 `EventStatusChanged`**。
  2. 前端 `frontend/src/usage/controller.js` 新增 `observeUsageChanged(events)`：
     - 匹配当前可见 pane 的 `runtimeToken` 或 `sessionId` 时，立刻调用 `refreshToken(token, { force: true })`；
     - 5s 定时器仅刷新“非推送型”可见终端（或降为极低频兜底，如 60s），Codex 可见终端不再每 5s 轮询后端。
- **先补确定性测试**
  - `internal/provider/codex/live_test.go`：构造 `thread/tokenUsage/updated` 帧，断言发射 `EventUsageChanged` 且 **0 次** `EventStatusChanged`。
  - `frontend/test/usage-controller.test.js`：验证收到 `usage:changed` 立即刷新 Codex token；推进 fake timer 5s 不再对推送型 Codex 终端发起 `GetUsageSummary`。
- **允许修改范围**
  - 修改：`internal/provider/codex/live.go`、`internal/provider/codex/shared_live.go`、`internal/provider/codex/shared_owner.go`、`frontend/src/usage/controller.js`、`frontend/src/app/bootstrap.js` 及对应测试
- **验收命令**
  - `go test -race ./internal/provider/codex ./internal/app`
  - `cd frontend; npm test`

---

#### Task 2.2：抽取 `internal/winwatch`，消除 Antigravity 每终端 300ms 轮询与 15m 额度定时器

- **现状问题**
  - `internal/provider/antigravity/antigravity.go:339-351` 为每个 AG 终端起一个 300ms `time.NewTicker` 读锁轮询 `snapshot.json`。
  - 与此同时，`internal/state/review_watch_windows.go` 已经实现并验证了 Windows `ReadDirectoryChanges` 异步目录监听。
  - 前端 `frontend/src/quota/controller.js:27-31` 对 `antigravity` 依然挂着 15 分钟轮询定时器。
- **目标设计**
  1. **抽取公共目录监听包 `internal/winwatch`**（`watch_windows.go`、`watch_other.go`、`watch_windows_test.go`）：
     - 提供 `WatchDir(ctx context.Context, dir string, match func(filename string) bool) (<-chan struct{}, error)`（可选 `Recursive bool` 选项，供后续 Task 2.3 复用）。
     - 保留 `internal/state/review_watch_windows.go` 已验证的全部内核安全细节：`runtime.Pinner`、`OVERLAPPED`、`CancelIoEx` 后同步 `GetOverlappedResult` 回收、`ERROR_NOTIFY_ENUM_DIR` 溢出保守触发、短文件名 `~` 兼容。
     - `internal/state/review_watch_windows.go` 改为薄封装调用 `winwatch.WatchDir`。
  2. **改造 Antigravity 运行态监听**（`internal/provider/antigravity/antigravity.go`）：
     - 终端启动后先读一次快照，随后挂 `winwatch.WatchDir(ctx, root, matchSnapshotFile)`，仅在目录通知到达时执行 `p.refresh(token, r)`；
     - 若操作系统目录监听不可用或通道意外关闭，才降级到 1s 低频兜底重试并尝试重新注册监听；
     - 终端关闭 `cleanup` 时仍做最后一次 `p.refresh` 保证尾部状态不丢。
     - *(备选延伸：本步零变更 helper 进程协议，改动最小；若后续实测发现特殊环境下仍需绕开文件系统通知，可在同一接口下追加 Codex relay 同款 `127.0.0.1:0 + 256-bit Bearer Token + Origin==""` 本地回调唤醒。)*
  3. **前端停用 AG 15 分钟额度定时器**：
     - `frontend/src/quota/controller.js` 的 `syncTimer()` 在当前 provider 支持额度推送时不再武装 `setInterval`（仍保留手动点击刷新和切会话同步）。
- **先补确定性测试**
  - `internal/winwatch/watch_windows_test.go`：测试原子替换文件（`CreateTemp` + `os.Rename`）触发通知、无关文件过滤、context 取消无泄漏/无悬挂 I/O。
  - `internal/provider/antigravity/antigravity_test.go`：验证写入 `snapshot.json` 后事件驱动立即触发 `OnChange`/`EventQuotaChanged`（不靠 300ms 定时空转），以及监听失败自动降级分支。
  - `frontend/test/quota-controller.test.js`：验证选中 `antigravity` 时不启动 15m 轮询器，收到 `quota:changed` 立即拉取。
- **允许修改范围**
  - 新增：`internal/winwatch/*`
  - 修改：`internal/state/review_watch_windows.go`、`internal/state/review_watch_other.go`、`internal/provider/antigravity/antigravity.go`、`internal/provider/antigravity/antigravity_test.go`、`frontend/src/quota/controller.js`、`frontend/test/quota-controller.test.js`
- **验收命令**
  - `go test -race ./internal/winwatch ./internal/state ./internal/provider/antigravity ./internal/app`
  - `cd frontend; npm test`

---

#### Task 2.3：修复 Claude `Signature` 盲区与 `~/.claude/projects` 目录变更监听

- **现状问题**
  - `internal/agent/agent.go:92-99` 的 `Signature` 仅拼接 `SessionID|State|Status|Kind`，未包含 `WaitingFor`、`Name`、`BackgroundTasks`；当仅等待审批类型或会话名变化时不会触发 `agents:update`。
  - Claude 历史目录与 JSONL 用量目前无目录变更感知，高度依赖前端 5s（新会话配对）与 30s（历史对账）/ 5s（用量）定时扫描。
- **目标设计**
  1. **补全 `agent.Signature`**：纳入 `WaitingFor`、`Name`、`strconv.Itoa(a.BackgroundTasks)`（先补失败单测再改）。
  2. **按需挂 `~/.claude/projects` 递归目录监听**（复用 Task 2.2 的 `internal/winwatch`，仅监听 `.jsonl` 变更，合并防抖 300ms）：
     - 收到变更后失效 `sessionCatalog` 缓存并发射 `EventHistoryChanged(Claude)` 与 `EventUsageChanged(Claude)`；
     - 若目录尚不存在或 OS 监听失败，静默降级回现有定时对账，不报错阻塞启动。
  3. **前端配合降频**：仅在 `usage:changed` 可用且目录监听生效时保持 Claude 5s 用量刷新或放宽兜底周期（注：若用户选择保守策略，本步可先只做 `Signature` 修复 + 目录变更驱动 `HistoryChanged`/`UsageChanged`，不激进拉长 Claude 兜底周期，确保零延迟回退）。
- **先补确定性测试**
  - `internal/agent/agent_test.go`：验证仅 `WaitingFor`（如 `"" -> "approval"`）或 `Name` 变化时 `Signature` 发生变化并触发 `Watcher.emit`。
  - `internal/app/claude_watch_test.go`（使用 `t.TempDir()` 注入目录）：验证在临时 `projects` 目录下写入 `.jsonl` 后，防抖触发 `HistoryChanged(Claude)` 与 `UsageChanged(Claude)`。
- **允许修改范围**
  - 新增：`internal/app/claude_watch.go`、`internal/app/claude_watch_test.go`
  - 修改：`internal/agent/agent.go`、`internal/agent/agent_test.go`、`internal/app/app.go`、`internal/winwatch/*`（若需补 `Recursive` 参数）
- **验收命令**
  - `go test -race ./internal/agent ./internal/winwatch ./internal/app`

---

#### Task 2.4：审核反馈与文件指令回执推送化，取消弹窗高频轮询

- **现状问题**
  - 后端审核反馈分发已用 `ReadDirectoryChanges` 事件唤醒，但状态推进后没有通知前端；
  - `frontend/src/reviews/feedback.js:140` 弹窗打开时每 2s 轮询 `GetReviewFeedbackView`；
  - `frontend/src/sessions/file-instructions.js:138` 弹窗打开时每 1.5s 轮询 `ListFileInstructions`。
- **目标设计**
  1. **后端发射 `EventDeliveryChanged`**：
     - 审核反馈入队、取消、分发阶段变化（`queued -> dispatching -> accepted/unknown/canceled`）及捕获新报告时，发射 `EventDeliveryChanged{DeliveryKind: "review_feedback", ReviewID}`；
     - 文件指令准备、发送与阶段推进时，发射 `EventDeliveryChanged{DeliveryKind: "file_instruction", SessionID: target}`。
  2. **前端订阅 `delivery:changed` 停用无条件轮询**：
     - `reviews/feedback.js` 弹窗打开后不再无条件起 2s 轮询，收到匹配当前 `reviewId` 的 `delivery:changed` 时调用 `load(false, true)`；
     - `sessions/file-instructions.js` 收到匹配当前 `target.id` 的 `delivery:changed` 时调用 `loadHistory()`；**仅当存在 `antigravity` 且阶段为 `submitted`（需异步读本地 transcript 核验回执）的任务时**才按需启动短时退避重试，一旦全部进入终态立即停表。
- **先补确定性测试**
  - `internal/app/review_workflow_test.go`、`internal/app/file_tasks_test.go`：验证状态流转时发射对应的 `EventDeliveryChanged`。
  - `frontend/test/review-feedback.test.js`、`frontend/test/file-instructions.test.js`：验证弹窗打开后不盲目轮询，收到 `delivery:changed` 立即刷新；AG 存在 `submitted` 未决任务时按需检查并在落入终态后清除定时器。
- **允许修改范围**
  - 修改：`internal/app/review_workflow.go`、`internal/app/file_tasks.go`、`frontend/src/reviews/feedback.js`、`frontend/src/sessions/file-instructions.js`、`frontend/src/app/bootstrap.js` 及对应测试
- **验收命令**
  - `go test -race ./internal/app`
  - `cd frontend; npm test`

---

### Phase 3：前端编排解耦与能力描述符收敛

#### Task 3.1：扩充 `provider.Descriptor` 能力字段，清理前端 provider 硬编码分支

- **现状问题**
  - 前端多处直接判断 `provider === 'antigravity'` / `provider === 'codex'` / `provider === 'claude'` 来决定业务行为：
    - `frontend/src/agents/controller.js:130`（临时终端提示文案）；
    - `frontend/src/agents/controller.js:197`（是否基于状态差分推导完成态）；
    - `frontend/src/quota/controller.js:44`（是否走推送额度、跳过冷却/定时器）；
    - `frontend/src/usage/controller.js`（是否走推送用量、是否预取项目用量）；
    - `frontend/src/sessions/file-instructions.js:13,44,112`（手动复制复审 vs AG 输入区就绪确认 vs RPC 直发）。
- **目标设计**
  1. 在 `internal/provider/provider.go` 的 `Descriptor` 扩展向后兼容字段：
     ```go
     UsagePush            bool   `json:"usagePush,omitempty"`
     QuotaPush            bool   `json:"quotaPush,omitempty"`
     HasCompletionSignal  bool   `json:"hasCompletionSignal,omitempty"`
     HasProjectUsage      bool   `json:"hasProjectUsage,omitempty"`
     FileSendMode         string `json:"fileSendMode,omitempty"` // "rpc" | "terminal_guarded" | "manual"
     TemporarySessionNote string `json:"temporarySessionNote,omitempty"`
     ```
  2. 三个 Adapter 在各自 `Descriptor()` 中声明自身能力（Codex：`UsagePush: true, HasCompletionSignal: true, FileSendMode: "rpc"`；Claude：`HasCompletionSignal: true, HasProjectUsage: true, FileSendMode: "manual"`；Antigravity：`QuotaPush: true, FileSendMode: "terminal_guarded", TemporarySessionNote: "退出时确认保存后恢复"`）。
  3. 前端统一读取 `state.agentProviders.get(provider)` 的能力标志（保留缺省回退以兼容只注入精简 mock state 的旧单测）。
- **先补确定性测试**
  - `internal/app/providers_test.go`：断言 `ListAgentProviders()` 返回三家完整能力描述符。
  - 前端对应 controller 单测：通过伪造自定义 provider 描述符验证行为完全由能力字段驱动，无需硬编码名称。
- **允许修改范围**
  - 修改：`internal/provider/provider.go`、`internal/provider/claude/claude.go`、`internal/provider/codex/adapter.go`、`internal/provider/antigravity/antigravity.go`、`frontend/src/agents/controller.js`、`frontend/src/quota/controller.js`、`frontend/src/usage/controller.js`、`frontend/src/sessions/file-instructions.js` 及对应测试
- **验收命令**
  - `go test -race ./internal/provider/... ./internal/app`
  - `cd frontend; npm test`

---

#### Task 3.2：引入前端轻量事件总线，解耦 `bootstrap.js` 网状闭包

- **现状问题**
  - `frontend/src/app/bootstrap.js:65-350` 提前声明十余个 `let xxxController` 变量，并通过 `onChange`、`onAgents`、`onExit`、`onDispose`、`onPair`、`onUnreadChange` 交叉手工扇出调用 5–7 个其他 controller，初始化顺序强耦合，新增联动极易漏接或制造隐式循环调用。
- **目标设计**
  1. 新增 `frontend/src/app/events.js`（零依赖、约 40 行）：
     - `createEventBus()` 返回 `{ on(topic, handler) -> unsubscribe, emit(topic, payload), clear() }`；
     - 单个 listener 抛错不阻断同主题其他订阅者（可转发给 `onError`）。
  2. 明确前后端事件职责分层：
     - **Wails 事件边界**（集中在 `bootstrap.js` 的 `start()`）：只做“接收 Wails 推送 → 转投到前端总线或直接驱动对应 controller”；
     - **前端领域总线主题**：`terminal:activated`、`terminal:exited`、`terminal:disposed`、`session:paired`、`agents:updated`、`unread:changed`、`pane:changed`、`reviews:changed`、`usage:changed`、`quota:changed`、`delivery:changed`。
  3. 各 controller 仅保留**同步命令/动作类回调**（如 `openReviewSession`、打开弹窗），所有“状态变化后的多方广播联动”改由订阅总线完成；`bootstrap.js` 的 `stop()` 统一释放全部总线订阅。
- **先补确定性测试**
  - 新增 `frontend/test/event-bus.test.js`：覆盖订阅/退订、重复退订幂等、异常隔离、`clear()` 清理。
  - 既有 `frontend/test/bootstrap.test.js` 全量通过（可补充一次退出/配对/额度变更联动断言，验证 `stop()` 后不再响应延迟事件）。
- **允许修改范围**
  - 新增：`frontend/src/app/events.js`、`frontend/test/event-bus.test.js`
  - 修改：`frontend/src/app/bootstrap.js` 及少量需接收 `bus` 或精简回调签名的 controller（保持既有工厂函数默认参数向后兼容，不破坏独立单测）
- **验收命令**
  - `cd frontend; node --check src/app/*.js; npm test`

---

### Phase 4（可选，单独确认后再执行）：Antigravity 轻量 Status Helper 瘦身

- **背景与权衡**
  - 在纯 TUI 模式下，`agy` 的 `statusLine` 每次状态更新通过 `cmd /c` 拉起 `TheOne.exe --internal-antigravity-status`。由于 `TheOne.exe` 内嵌了前端静态资源与 Wails/WebView2 绑定，单次进程映像加载相对较重，且经过了一层 `.cmd` 批处理跳转。
- **可选改造方案（二选一）**
  - **方案 4A（最小改动，仅去 `.cmd` 跳转）**：仅在路径不含引号/控制字符的安全场景下直接配置可执行路径，减少一层批处理解释器；仍保持单 exe 发布形态。
  - **方案 4B（独立极简 Helper）**：新增 `cmd/theone-agy-status`（纯 Go 标准库 + `golang.org/x/sys/windows`，不引 Wails、不嵌前端），构建为体积极小的独立辅助程序（或嵌入主程序按哈希释放到 `LocalAppData`），替换 `THEONE_AGY_HOST`。
- **注意风险**
  - 方案 4B 会改变单文件 exe 分发形态或引入运行时释放 exe 行为（在 Windows Defender / 企业终端安全软件下容易触发额外扫描或误报），因此**默认不纳入 Phase 1–3，待前三阶段稳定且实测有明显性能诉求后再单独评估立项**。

---

## 6. 全流程验收测试矩阵

### 每 Task 必跑命令

```powershell
# 1. Go 格式化（仅针对修改过的 Go 文件）与静态检查
gofmt -l <modified-go-files>
go vet ./...
go vet -tags "webview2 production" ./...

# 2. Go 竞态单测
go test -race ./...

# 3. 前端全量单测
cd frontend
npm test
cd ..

# 4. 空白与换行检查（严禁整文件 CRLF 噪声）
git diff --check
```

### 每 Phase 里程碑必跑命令（前端打包 + Windows 生产构建）

```powershell
cd frontend
npm run build
npm test
cd ..

New-Item -ItemType Directory -Force .codex-build | Out-Null
$env:GOOS = "windows"
$env:GOARCH = "amd64"
$env:CGO_ENABLED = "0"
go build -buildvcs=false -tags "webview2 production" `
  -ldflags "-s -w -H windowsgui -X github.com/gp-alex-chen/claude-session-manager/internal/app.Version=decouple-check" `
  -o .codex-build/TheOne-decouple-check.exe .

# 校验产物存在、非零、Windows PE 头 MZ（0x4D 0x5A）与哈希
$path = ".codex-build/TheOne-decouple-check.exe"
$bytes = [System.IO.File]::ReadAllBytes($path)
"{0} bytes, MZ={1}" -f $bytes.Length, ($bytes[0] -eq 0x4D -and $bytes[1] -eq 0x5A)
Get-FileHash -Algorithm SHA256 $path
```

### 集成测试与人工核验边界

- 若本机具备 CLI / ConPTY 条件，按修改范围补跑：
  - `go test -tags integration ./internal/provider/antigravity -v`
  - `go test -tags integration ./internal/provider/codex -v`
  - `go test -tags integration ./internal/app -run 'TestReview|TestFileTasks' -v`
- 凡未实际执行的真实桌面 GUI、真实 Claude/Codex/Antigravity CLI、真实 ConPTY 交互验收，必须在每阶段交接报告中明确标注。
- 完成后同步更新 [docs/maintenance.md](maintenance.md) 中的事件总线、目录监听与能力描述符说明。

---

## 7. 风险登记表与开工前待确认项

### 风险登记表

| 风险 | 关联任务 | 缓解措施 |
| --- | --- | --- |
| 将 `codexStatusLocked` 对账异步化后，应用快速关闭时最后一次原生会话绑定来不及写入 | Task 1.1 | `Shutdown` 与 `UpdateToLatest` 保持同步 `sealProviderRestoration()` + `reconcileRestorableIdentities(ctx, true)` 屏障，并用 `shutdown -> persist -> startup -> restore` 单测锁死 |
| `agents:update` 去掉第 2 参数后，旧前端缓存或遗漏测试仍按双参数解包 | Task 1.2 | 前后端同任务原子切换；同步运行 `bootstrap.test.js`、`quota-controller.test.js` 与 `npm run build` 验证 |
| `internal/winwatch` 在 Windows 目录被删除/重命名时出现悬挂 I/O 或句柄泄漏 | Task 2.2 | 复用已验证的 `CancelIoEx` + 等待 `GetOverlappedResult` 回收模式；在 `removeRuntime` 删除临时目录前先 `cancel()` 并等 `<-r.done` 释放目录句柄 |
| `~/.claude/projects` 递归目录监听在大型项目集下产生高频文件事件风暴 | Task 2.3 | 仅过滤 `.jsonl` 变更并做 300ms 合并防抖；单次变更只置位 dirty 标志不直接同步扫全盘 |
| 停用弹窗 1.5s 轮询后，Antigravity `submitted` 文件指令回执未及时更新 | Task 2.4 | `file-instructions.js` 对存在未决 `submitted` 任务的 AG 会话保留按需短退避检查，进入终态即停止 |
| 前端 `bootstrap.js` 改用事件总线后破坏同步执行时序（如聚焦前必须先切 pane） | Task 3.2 | 仅把“一对多状态广播”迁入事件总线，命令/流程编排类调用（如打开弹窗、启动会话）继续保持显式同步函数调用 |

### 开工前建议确认的 3 个决策

1. **Phase 0 分支起点**：当前 `main` 已到 `b63fd4a`（仅剩 `AGENTS.md` 和两份 `docs/*.md` 未提交），正式开工改代码前是否先同步/收口工作树再新建独立分支？
2. **Task 2.3（Claude 目录监听范围）**：是否一并给 `~/.claude/projects` 加上 `winwatch` 目录监听，还是本轮先只修 `agent.Signature` 盲区？
3. **Phase 4（Antigravity 独立轻量 Helper）**：本轮先保持单 exe 不拆（只做 Task 2.2 去掉 300ms 轮询），等前三个阶段跑稳后再评估是否单独拆小 helper，是否符合你的预期？

---

## 8. 实施审核记录与收尾项（2026-12-10）

审核范围：`main` 分支 `b63fd4a..9181bb4` 共 8 个提交（只读代码审核，未改动业务源码）。

### 8.1 阶段完成度与提交映射

| 阶段 / 任务 | 提交 Hash | 结论 | 核心核验点 |
| --- | --- | --- | --- |
| **Phase 0**（分支与工作树收口） | — | 流程偏差（非代码缺陷） | 8 个提交直接落在 `main`（领先 `origin/main` 21 个提交），工作区仍留有 `M AGENTS.md` 与 `?? docs/*.md`；提交说明使用英文（后续新提交统一遵守中文提交说明规则，不改写已有历史）。 |
| **Task 1.1**（拆解 `emitAgentUpdate` / `codexStatusLocked`） | `61b57cf` | 通过 | 新增 `internal/app/reconcile.go` / `reconcile_test.go`：`statusSnapshot` 纯内存投影，外部 `RestorableSessions` 与 Claude 历史查询全在 `launch.mu` 外执行并通过 `identityQuerySlot` 合并在途查询；`trackClaudeReview` 消除空闲读 `reviews.json`；`Shutdown` 与 `UpdateToLatest` 保留同步恢复屏障；`terminal.Manager` 新增 `IdentityTicket` / `ChangeIdentity` 原子护栏。 |
| **Task 1.2**（`provider.EventSink` + `eventDispatcher`） | `4bf214e` | 通过（含小遗留 `P-1`） | 新增 `internal/provider/events.go` 与 `internal/app/events.go`（含失败更新 `retain` 与 `quotaSeen` 去重）；拆除 `agents:update` 第 2 参数夹带及 `QuotaRevision()` 匿名接口断言，切换至独立 `quota:changed`。 |
| **Task 2.1**（Codex 用量推送 + 停用 5s 盲轮询） | `3ff571c` | 通过 | `internal/provider/codex/live.go` 拆分 `statusChanged` 与 `usageChanged`，`thread/tokenUsage/updated` 仅发 `EventUsageChanged`、0 次误触发 `agents:update`；`frontend/src/usage/controller.js` 响应 `usage:changed`（隐藏 pane 仅标脏不发 RPC），5s 定时器跳过 `usagePush` 终端。 |
| **Task 2.2**（`internal/winwatch` + 去 AG 300ms / 15m 轮询） | `0c435b3` | 通过 | 抽出 `internal/winwatch/watch_windows.go`（保留 `runtime.Pinner`、`CancelIoEx` + 同步 `GetOverlappedResult` 回收、溢出保守触发），`internal/state` 改为薄封装；`internal/provider/antigravity/snapshot_watch.go` 替换 300ms ticker 并补齐忙锁重试、降级重试与 `refreshFinal`；`frontend/src/quota/controller.js` 对 `quotaPush` 停用 15 分钟定时器。 |
| **Task 2.3**（Claude `Signature` 补全 + 项目目录监听） | `9b605fa` | 通过 | `internal/agent/agent.go` `Signature` 纳入 `WaitingFor`、`Name`、`BackgroundTasks` 且使用 `strconv.Quote` 防分隔符碰撞；新增 `internal/app/claude_watch.go` 递归监听 `.jsonl`、300ms 防抖后仅失效缓存并发 `HistoryChanged` + `UsageChanged`，失败静默降级不阻塞启动。 |
| **Task 2.4**（审核反馈与文件指令回执推送化） | `8f202e5` | 通过（超预期覆盖跨实例） | 本地事务与跨实例目录监听（`reviews.json` + 新增 `file-tasks.json` 监听）均发射 `delivery:changed`；前端 `feedback.js` 与 `file-instructions.js` 停用默认 2s/1.5s 轮询，仅在 `terminal_guarded` 存在 `submitted` 未决任务时启用 1.5s→12s 指数退避重试并在终态自动停表。 |
| **Task 3.1**（`Descriptor` 能力字段与前端硬编码收敛） | `71abe4b` | 通过（含轻微残留 `P-2`） | `internal/provider/provider.go` 补齐能力字段并额外增加 `CompletionMode`（`state_diff` / `native_turn` / `none`）；新增 `frontend/src/agents/capabilities.js` 统一兜底与归一化。 |
| **Task 3.2**（前端事件总线解耦 `bootstrap.js`） | `9181bb4` | 通过 | 新增 `frontend/src/app/events.js` 与 `frontend/test/event-bus.test.js`；`bootstrap.js` 通过 `registerBusSubscriptions()` 收口跨 controller 广播，`stop()` 清理总线并用 `generation` 隔离过期回调；已同步更新 `README.md` 与 `docs/maintenance.md`。 |
| **Phase 4**（可选：AG 轻量 Helper） | — | 按约保留未实施 | 待单独评估单 exe 分发形态与安全软件影响后再决定是否立项。 |

### 8.2 待收尾与低优先级跟踪项

| 编号 | 级别 | 关联任务 | 位置 | 说明 | 后续建议 / 验收标准 |
| --- | --- | --- | --- | --- | --- |
| **P-1** | 建议改（低优先级） | Task 1.2 / 3.1 | `internal/app/notification.go:68-75`、`internal/app/providers.go:186-192` | `bridgeNotificationStatus` 仍硬编码 `switch id { case provider.Claude, provider.Codex: }`，`emitAgentUpdate` 仍硬编码过滤 `provider.Codex`，未在 Task 3.1 新增 `HasCompletionSignal` 后改为按 `Descriptor().HasCompletionSignal` 驱动（注：`app.go:148` 保留 Claude 在 `watcher.observe` 侧喂数据属合理设计，保证首个空快照到达通知状态机）。 | 后续扩充新 provider 或顺手清理时，改为按 `Descriptor().HasCompletionSignal` 判断并在 `emitAgentUpdate` 中按非 Claude 能力集路由，补测自定义 provider 通知桥接。 |
| **P-2** | 建议改（低优先级） | Task 3.1 | `frontend/src/agents/controller.js:44,192`、`frontend/src/agents/capabilities.js:24` | 仍保留 3 处轻量名称特判（`provider === 'codex' \|\| provider === 'antigravity'`、`agent.provider !== 'claude'`、`provider === 'antigravity' ? 'AG' : result.name`），当前 3 家行为正常，但不利于后续直接扩展第四家。 | 后续如新增第 4 个 provider 时，将“运行态标识键规则 / 状态分类规则 / 简短显示名”一并收敛至 `Descriptor` 能力字段并补单测。 |
| **P-3** | 行为提示（非缺陷） | Task 2.4 | `internal/app/events.go:170-186` | `deliverySnapshotObserver` 在应用启动首次扫描时因 `previous == nil`，会对本地已有 `reviews.json` / `file-tasks.json` 的每个键发射一次初始 `delivery:changed`（已有单测 `file_tasks_test.go:262-263`、`review_workflow_test.go:604-607` 显式覆盖；弹窗未打开时前端早退无额外后端查询）。 | 保持现状即可；若未来历史任务条目极多，可评估仅在变更或存在活跃未决条目时触发初始刷新。 |
| **P-4** | 必做（收尾验证） | 第 6 节里程碑 | `frontend/package.json`、`.codex-build/` | 尚未在 `9181bb4` 上完成前端打包（`cd frontend; npm run build`）、Windows 生产构建（`GOOS=windows GOARCH=amd64 CGO_ENABLED=0` + `-tags "webview2 production"`，核验 PE `MZ` 头、非零体积与 SHA256），以及 `-tags integration` / 真机 GUI / 真实 CLI 与 ConPTY 验收。 | 发布或最终验收前按第 6 节补跑完整构建与可用集成测试，并确认重新生成的 `claude_*_helper.cjs` 与 `docs/claude-*-third-party-notices.txt` 无意外差异。 |

### 8.3 审核实测记录（2026-12-10）

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 改动 Go 文件格式 | `gofmt -l`（仅 `b63fd4a..9181bb4` 触及的 `.go` 文件） | 通过（0 未格式化文件） |
| Go 静态检查 | `go vet ./...`、`go vet -tags "webview2 production" ./...` | 通过（均退出 0） |
| Go 全量竞态单测 | `go test -race ./...` | 通过（18 个包全部 `ok`，含新增 `internal/winwatch`） |
| 前端全量单测 | `cd frontend; npm test` | 通过（600 / 600 通过，较基线净增 55 条，0 失败） |
| 空白/格式检查 | `git diff --check` | 通过（退出 0） |
| 未执行项 | `cd frontend; npm run build`、Windows `webview2 production` 完整构建、`-tags integration`、真机 GUI / 真实 Claude·Codex·Antigravity CLI / 真实 ConPTY | 未执行（见 `P-4`） |

### 8.4 后续收尾状态（2026-12-11）

8.1–8.3 节保留 12 月 10 日的审核快照。P-1 已由 `e992cbd` 收敛为提供方能力驱动的通知桥接与完成判定，P-2 已由 `f619205` 收敛状态标识、分类及简称。P-3 仍是预期的初始快照失效行为；后续报告交付使用独立业务事件，启动恢复不会重播历史交付，见 [审核连接线](session-review.md#审核连接线)。Phase 4 保持未立项。

P-4 在后续主分支（含紧凑 CLI 布局、审核交付与测试治理）补做以下验收：

- 前端 `npm test`：591 项通过、0 失败；`npm run build` 通过，未产生 SDK helper 或 notices 的额外源码差异。
- Go `go test ./...`、`go test -race ./...`、`go vet ./...`、`go vet -tags "webview2 production" ./...` 和相关 integration 包 vet 均通过；涉及的 Go 提交内容通过 gofmt，Git diff 空白检查通过。
- Windows `webview2 production` 体验构建：临时验证程序版本 `dev-native-test`，16,661,504 字节，PE `MZ`、amd64 架构正常，SHA256 `9E8B37E503DF7727AF1938919653C8470351EA2461AD403D885984574738C71A`。未替换用户程序。
- `go test -tags integration ./internal/provider/codex -run 'Integration$' -v -count=1`：Codex CLI 0.175.0，14 个顶层用例全部通过、0 跳过，耗时约 102 秒（`45e8415`）。
- `go test -tags integration ./internal/app -run '^TestAGFileInstructionNativeExistingTerminalIntegration$' -v -count=1`：Antigravity CLI 1.5.22，通过文件交付、独立审核终端、不安装 Hook 及原生退出清理检查（`22872ed`）。

上述原生验证使用隔离配置目录、合成会话和 loopback 模拟模型。没有执行真实账号的模型请求、真实 Claude CLI 全链路、Wails 桌面人工验收或 release 发布验证；这些边界仍保留。
