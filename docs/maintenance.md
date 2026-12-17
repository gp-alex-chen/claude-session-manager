# 维护与扩展手册

本项目是 Windows-only 的 Wails v2 应用：`main.go` 是 embed/Wails composition root，业务绑定和编排位于 `internal/app`，前端入口只负责创建 `app/bootstrap.js` 并启动应用。

## 架构与数据流

项目新建入口由 `sessions/agent-ring.js` 管理，以项目行 `+` 为锚点展开环形 Agent 菜单，复用 `provider-icons.js` 内置图标；选择后仍调用现有 `startNew(dir, provider)`，不改变后端启动协议。模块负责方向键/Home/End、Esc 焦点归还、外部点击、锚点滚动、窗口变化和 stop 清理。普通终端输出的滚动不应收起菜单。菜单范围为 160px，圆环直径为 132px，Agent 中心半径为 56px，保持 44px 点击区域。圆环、中心按钮和名称同步淡入，三个图标使用 150ms ease 同步淡入并仅向上轻移 4px；无错峰、旋转、缩放或悬停放大。动效由应用「启用界面动画」开关控制，不跟随系统减少动态效果设置；位置变量 `--agent-ring-x/y` 由该模块持有。`agent-ring.test.js` 覆盖精确目录/Agent 路由、重复和迟到点击、键盘/焦点、边缘定位及滚动边界。

Antigravity 原生删除能力检测必须同时读取 stdout 和 stderr：1.5.22 的 `conversations clean --help` 退出成功但帮助位于 stderr。合并输出仍限制 1 MiB，`provider/bounded_writer.go` 使用非嵌入 Buffer 的 Write-only 限额写入器，防止 `io.Copy` 通过 `ReadFrom` 绕过限制；模型列表与 Claude SDK 重命名、删除及最近回复共用该写入器，`internal/provider/claude` 中的 `runClaudeHelper` 统一超时、Node/stdin、JSON 解析与有界输出，各操作保留独立确认与诊断；精确命令/ID/`--yes` 匹配与退出码校验继续保留。`provider/antigravity/native_delete_probe_test.go` 用合成子进程验证输出流及失败边界；真实 1.5.22 的只读帮助验证使用 integration tag，不依赖用户历史。

会话审核第一版的使用、数据和恢复约定见 [会话审核](session-review.md)。`reviews/controller.js` 管理空文本框、输入框下方的常用要求、模型下拉与面板焦点；`reviews/hierarchy.js` 只组织导航关系；`reviews/deletion.js` 管理原生删除确认及只读核验。`reviews/feedback.js` 管理不可变报告预览、用户编辑的反馈、投递历史与目标级 delivery 失效事件；状态补读不替换当前报告版本或草稿。后端 `internal/app/reviews.go`、`review_models.go` 、`review_delete.go`、`review_workflow.go` 和 `review_continuation.go` 提供审核绑定，`internal/state/reviews.go` 持久化模板和不可变要求快照，`review_deletion.go` 保存删除阶段与精确清理本地引用。`internal/provider/review_models.go` 定义模型目录契约，三家子包各自提供实现：Claude 官方别名，Codex 原生 `model/list`，Antigravity 原生 `agy models` 及确切预算变体。模型目录影响新建选择，不改变旧审核或原生恢复；前端按请求代次忽略旧目录，AG 预算预设明确显示，不能把目录第一条预算变体隐含为 CLI 默认。每次新建审核成功启动 PTY 后，`StartReviewSession` 按原会话 `provider.DecodeKey(parentId).Provider` 将选定的目标审核 Agent、模型与思考等级原子写入 `reviews.json` 的 `defaults`（启动失败不覆盖）；打开审核面板时按原会话源 Agent 自动回填目标 Agent、对应模型（含 AG `effortModels` 变体反查）及思考等级，用户手动修改后不被迟到的 `LoadReviewState` 覆盖。新增绑定同时维护 Go 方法存在性测试、Wails wrapper、前端 API 和 binding 测试。Claude 审核预分配 ID 但先不持久化恢复权限；Codex 先核验原生保存；Antigravity 观察身份和退出恢复授权分开。`ChildID` 是已分配或观察到的审核身份，单凭它不能恢复终端。规则保存、关系记录和普通历史刷新不能重发审核初始消息。

前端公共弹窗行为由 `frontend/src/ui/modal.js` 统一：按钮/字段 DOM 工厂、遮罩关闭、Escape/Tab 焦点循环、workspace inert 的所有权和焦点归还。各审核/文件指令/归档控制器仍独立处理 busy、代次和关闭请求；复审父面板等待子确认时保留自己的 inert/return-focus 所有权，返回后恢复原草稿与焦点；归档保留 document 键盘监听，从侧栏按钮打开时固定归还侧栏按钮，从命令面板打开时则归还弹窗记录的原先焦点。命令面板由 `frontend/src/ui/command-palette.js` 与 `frontend/src/app/commands.js` 实现，经 `Alt+X` / `Ctrl+Shift+P` 呼出并在 xterm `onShortcut` 与 `document` 键盘入口统一拦截（防 `\x1bx` 泄漏至终端且尊重其他 inert 弹窗），支持中英文/关键词/多词/子序列模糊过滤、`↑↓`/`Ctrl+N`/`Ctrl+P`/`Ctrl+G`/`Esc` 导航、IME 组合态保护（方向键与提交均放行给输入法）与内存级 MRU 置顶；执行会话相关命令前通过 `sessionController.verifySessionContext` 复核原终端实例、runtime token、正式身份与临时行状态，防止身份切换或同 token 替换后误操作新会话；显式请求复用审核时即使候选归零也保持禁用复用态，不静默回退到新建；侧栏开关命令经 `workspaceController.isSidebarCollapsed()` 读取真实收起状态；审核要求文本框另支持非组合态下的 `Ctrl+Enter` 快速发起。

`sessions/identity.js` 集中检查存活 runtime、正反向身份映射、关闭抑制及 AG/Codex 待确认身份；显式 preferred token 必须证明归属，不能在身份切换后命中旧会话。`providerForSession(state, id, {explicitProvider, inferLegacyKey})` 的优先级固定为共享结构化 provider、调用方显式 provider、允许时的旧审核键兼容、最后 Claude；审核树合成父会话与反馈导航共用此边界，`history.js` 与 `restore.js` 显式设置 `inferLegacyKey: false` 以保留旧 ID-only 状态或 Claude 默认语义，不从键猜测原生恢复租约；展示已退出终端仍使用原配对查询而非存活解析。`ui/delivery-history.js` 统一投递阶段文案与 DOM 行，保留旧反馈和文件任务各自的记录语义；bootstrap 的终端激活/窗格焦点共用 `syncActiveSession`。

原生删除由 `NativeDeletionProvider` 提供能力探测、删除和 fresh 历史核验。后台从审核记录取得 Agent、完整 UUID 和目录，不接受前端自行指定删除目录；用户确认后自动关闭已核实属于审核的终端，并取消精确目标的启动准备；已经 `/new` 或身份未知的终端保留。Manager 在 lifecycle 边界认领确切实例并返回 once ticket，PTY 关闭、Provider cleanup 和 pending 等待均在全局锁外完成；原生删除只在这些工作全部完成后开始。Codex 同时退休 observer 与 relay，AG 认领持有本次 fresh snapshot 的 shared 文件锁。尚未调用 native delete 的已完成 claim 失败可撤销 journal 重新确认，关闭超时/失败及 native unknown 不放开破坏性重放。原子保存 pending 后撤销自动恢复并移除打开引用，再调用 Claude SDK `deleteSession`、Codex `thread/delete` 或支持该命令的 Antigravity `conversations clean --yes UUID`。Codex 核验查询活动和归档的完整分页与全部已知原生来源，不复用侧栏筛选；部分读取失败不能证明目标不存在。AG 返回 0 仍须核验，旧 CLI 只提供原生 `/resume` → F4 指引。成功后先记 native_deleted，再依次清理精确本地引用和审核关系，最后移除操作记录。未知结果、本地保存失败和崩溃都保留可恢复状态；`LoadReviewState` 只读核验并收尾，绝不自动重放破坏性请求。pending 目标的恢复、普通启动和 AG 异步准备的最终 commit 均拒绝打开；前端保留可访问的待核验审核行。

审核启动直接把原生 CLI 交给 ConPTY，不能把自由文本拼回 Shell，也不能再以 GUI 子系统的 TheOne 作为控制台中间进程。`ReviewCommandLine()` 使用 `windows.ComposeCommandLine()`，对最终同一字符串检查 NUL 与 UTF-16 长度后原样启动。Provider 的 Env、Close 保留；Claude 审核始终走 StartUnboundWithOptions，不依赖 Env/Close 是否存在。进程关闭使用现有 ConPTY 生命周期。GUI PE 宿主与真实 ConPTY 的合成集成测试覆盖 argv、真实 TTY、中文输入、resize、TermKill/Shutdown 后附着子孙退出与 cleanup once；原审核 helper/JSON 启动路径已移除。`reviews.json` 和旧版本临时目录继续忽略，不清理用户既有文件。

不设置独立品牌栏或全局底栏，明暗主题开关位于约 32px 的工作区工具栏右侧；项目与路径、原状态消息及全项目会话汇总单行显示并截断，完整内容保留 title 提示，状态消息的 aria-live、严重性和清理定时器保持不变。CLI 优先布局将外侧 padding 缩至单屏 2px、分屏 4px，卡片圆角 4px；每个窗格使用约 34px 单行标题栏，原底部状态/CLI 审批指引迁入标题栏，累计 Token 与移出按钮保留，重复项目提示不再占行。窄窗格允许省略次要来源/项目和用量范围文字，完整值及审批指引保留 title/可访问名称；Token 弹层锚定紧凑标题高度并保留内部滚动。终端 host 减少内部 inset，独立 8px divider 轨道继续保留，拖动按扣除布局 padding 后的内容尺寸计算。UI 与终端主题分别保存。侧栏会话卡片采用极简设计：`#session-list` 通过 `scrollbar-gutter: stable` 与 `inline-meta.js` 内容宽度（`clientWidth`）监听消除滚动条切换引起的抖动和错位；常规卡片隐藏时间与空闲/未打开文字，只保留左侧品牌图标（彩色=已打开、灰色=未打开）、标题与右侧单一 `.s-indicator` 状态符号（按「红叹号失败/异常退出/中断 > 橙叹号待处理/删除待核验 > 绿色呼吸点执行中 > 蓝色静点未读 > 隐藏」优先级展示，读完即清蓝点；正式、已配对与未配对终端保留的异常末屏均归为失败态并在折叠项目下保持可见，成功重开后清除；完整实时状态与历史时间保留在侧栏卡片 tooltip 与品牌图标可访问名称中，窗格标题栏继续保留完整中文状态与退出说明；仅存在后台任务时显示 `.s-time` 行）；`⋯`/`×` 操作按钮收进 `.s-actions` 右侧绝对定位浮层，常规与选中态均隐藏，仅在悬停或键盘焦点时带卡片底色渐隐遮罩浮现且在存在可见状态符号时偏移至其左侧，不遮挡 `.s-indicator` 点击区、不影响标题排版；粗指针模式下操作区退回流内排布，同样不遮挡状态位。`refreshFoldState()` 同步状态符号、实时提示、隐藏行焦点和项目摘要。项目计数在搜索和已打开筛选前取导航快照，避免把筛选结果当作总数。历史提示使用现有 request/filter generation，重试只执行普通历史刷新，不再次初始化恢复。

```
main.go
  └─ frontend/src/main.js
       └─ app/bootstrap.js
            ├─ terminal controller
            ├─ agent controller
            ├─ session controller
            ├─ settings controller
            └─ update controller
```

后端职责按领域划分：

- `internal/app`：Wails 门面（原公开方法签名不变）与业务编排；`coordinators.go` 将生命周期、恢复、启动、adoption、审核、文件任务、历史通知各自的锁与状态归入私有协作者，纯状态方法由对应 receiver 管理。原锁偏序集中在 `app.go`：恢复批次用 `restore.mu`，原始 saved/closed/started 启动集合仍由 `lifecycle.mu` 保护；保持 `restore.mu → lifecycle.mu`、`launch.mu → launch.agentMu → adoptions.mu` 及已有跨域锁序。普通启动和 AG 异步准备保留各自锁/取消协议，共用 command 与 PTY 注册分支；AG、Claude 审核保留 unbound，普通启动保留测试注入和资源交接。
- `internal/provider/antigravity`：AG 适配、ACP 共享 metadata 服务、历史和 startup proof、审核、恢复授权、状态快照及文件投递进程/回执校验；`main.go` 直接使用 `HelperFlag` / `WriteSnapshot`，在 GUI 启动前处理内部状态回调。
- `internal/provider/claude`：Claude 适配、原生重命名/删除/最近回复、审核模型及账户额度；两个 SDK bundle 随实现包内嵌，构建脚本与合成测试路径同步，仍分别生成。
- `internal/provider/rpc`：独立的 stdio/流式 JSON-RPC 原语，`ProcessConn` 共用唯一 Close/Abort 与 Wait；`Session` 保留普通通知流与 metadata 丢通知模式，调用者串行请求并拥有 transport 生命周期，Codex/ACP 各自保留握手及协议设置。
- `internal/terminal`：ConPTY 启停、读写、resize、close、opaque token/绑定与原子退出快照；只依赖标准库和 ConPTY，不反向依赖 provider/session 或 Wails。App 校验各 Agent 的 runtime 与 canonical key，再调用通用 `BindIdentity`/`UnbindIdentity`。`CloseAllOptions` 依次合并 live、静态 ExtraBindings、SaveFirst 捕获绑定，移除已取消临时绑定；仅枚举活跃 PTY，然后与独立 Pending 合并。空绑定明确抑制恢复，保留通用 new- 临时 token 约定。CaptureExtra 仅用于 SaveFirst，保存结果的 finish 在 PTY 清理前恰好执行一次；失败保留活跃绑定和既有重试状态。
- `internal/state`：管理固定 LocalAppData 目录中的 `favorites.json`、`open-sessions.json`、`settings.json`、`projects.json` 和 `preferences.json`。所有读写共用进程内互斥锁；`state/document.go` 统一收藏、项目、偏好、通知、审核、文件任务和 Codex 能力缓存的跨进程文档锁、锁内 fresh load/变更/原子替换事务，并保留既有独立 dispatch lease。缺目录先创建，释放锁错误不覆盖原业务错误；标记未变更的事务不写盘。打开清单与 Shell 仍保留原快照写入语义。
- `internal/agent`：可启动/取消的 Watcher。后端通常约 1~2 秒拉取 `claude agents --json` 并推送 `agents:update`；签名纳入 WaitingFor、Name 和 BackgroundTasks，单独变化也立即推送。前端每 30 秒调用 GetAgents 作为 watcher 缓存兜底，不是每 10 秒直接轮询。
- `internal/session`：扫描和解析 `~/.claude/projects/**/*.jsonl`。
- `internal/usage`：解析 Claude usage、按 message ID 去重，并缓存会话/项目 token 汇总；由 App 的 `GetUsageSummary` 暴露只读查询。
- `internal/provider`：独立核心契约及 Registry、统一键校验、额度缓存与重置卡服务；不反向依赖任何实现子包或 RPC。`AgentProvider` 提供元数据和原始 ID 校验，`TerminalProvider` 准备启动方案；`HistoryProvider`、`StatusSource`、`StatusSnapshotSource` 和 `UsageProvider` 按能力实现。`StatusSnapshots` / `QueryStatusSnapshots` 只使用明确承诺纯内存的 Snapshot；AG 的主动 Status 刷新保留给身份核验等显式调用。Claude 包装原有 catalog/watcher/scanner；应用组合层注册三家实现。共享 `ExecutableEnvironment`、UUID/引用校验、限额输出及 Wails 的 `SessionReference` DTO 留在核心。
- `internal/provider/codex`：原生 RPC、历史/额度/重置卡、relay、审核与引用。本包私有 `preparedLaunch` 持有 relay 和 shared generation，再向 App 返回纯 `provider.LaunchSpec`；单终端 cleanup 关闭 relay 后结束 observer，共享服务仍由应用生命周期管理。Codex 通过官方 app-server `thread/list` 查询历史。生产注册共享服务版 `codex.Live`，由 `sharedCodexOwner` 按应用生命周期延迟启动单个原生 WebSocket app-server；各终端和 metadata 查询使用独立上游连接。原生终端使用 `codex --remote <loopback-relay-url> --remote-auth-token-env <VAR>`，恢复时追加 `resume <UUID>`。服务以中性用户目录启动，ConPTY 工作目录和用户会话的原生请求 cwd 均设置为对应项目，CLI 省略 cwd 时由宿主补充并由服务加载项目配置；项目路径不放入 Shell 命令参数。CLI 查找先尊重当前 PATH，缺失时检查绝对路径形式的 `CODEX_INSTALL_DIR` 和官方 `%LOCALAPPDATA%/Programs/OpenAI/Codex/bin/codex.exe`；不全盘扫描、不修改全局环境。已解析原生程序目录加入该终端的 PATH，App 不再用旧 PATH 重复否决已解析的程序。
- `provider.Descriptor` 保持既有注册、历史/状态/用量/额度/重命名能力，补充兼容的 `usagePush`、`quotaPush`、`hasCompletionSignal`、`hasProjectUsage`、`fileSendMode`、`temporarySessionNote`、`completionMode`、`statusKeyMode`、`statusMode` 和 `shortName`。前端 `agents/capabilities.js` 集中解析能力及旧描述符回退，根据能力选择定时器、项目用量、文件发送方式、完成提示和状态展示；仅缺省字段回退，显式 false 优先。状态键 `session` 直接使用会话标识，`runtime` 在正式配对前使用 runtimeToken、配对后使用 canonical key；状态分类 `basic` 保留原基础分类，`runtime` 额外区分原终端归属、未知状态和失败/中断。两种状态模式各自声明，不由 provider 名称或完成模式推导。Claude 使用 `session` / `basic`，Codex 与 AG 使用 `runtime` / `runtime`；文件指令就绪提示使用 `shortName`（未声明时兼容旧简称或完整显示名）。这些展示能力不改变原生身份确认与恢复协议。完成模式必须明确：Claude 为 `state_diff`，Codex 为 `native_turn`（须显式 completed 与 turnId），AG 为 `none`；不能因二者 hasCompletionSignal 同为 true 而对 Codex 推断成功。

| Provider | 用量推送 | 额度推送 | 项目用量 | 完成模式 | 文件发送 |
| --- | --- | --- | --- | --- | --- |
| Claude | 目录失效 + 保守 5s 兜底 | 否 | 是 | state_diff | manual |
| Codex | 是 | 否 | 否 | native_turn | rpc |
| Antigravity | 原生日志增量统计，按会话推送 | 是 | 否 | none | terminal_guarded |

- `internal/reviewfs`：项目审核材料路径、Windows 逐级目录 handle；独占写入、报告读取和字节哈希核验，不依赖 App 或持久化 DTO。
- `internal/winwatch`：可过滤、可递归的 Windows overlapped 目录变更监视；状态 journal、AG 快照与 Claude projects 复用同一内核取消/回收边界。监视关闭后由调用者安全降级，不读取业务内容。
- `internal/winproc`：Windows 无控制台子进程配置及 Job Object 生命周期；共享 Codex 和自定义通知挂起启动 → 绑定 Job → 恢复执行，Claude quota 保留绑定 Job 后放行 stdin gate 的优雅取消契约。Job 句柄关闭幂等，取消与绑定/终止串行；同步通知保留先终止 Job 再 kill 根进程的兜底。
- `internal/notify`：Windows 提示音。
- `internal/updater`：`v*-wails` Release 检查、下载和自替换。

会话控制器的领域协作者由 `sessions/controller.js` 接线：`projects.js` 独占项目入口绑定及导入/收藏/移除，`archive.js` 独占归档缓存、请求代次、徽标与弹窗生命周期，`identities.js` 独占 Claude adoption 队列、Codex 原生身份和 AG alias/观察缓存；`history.js` 独占历史缓存、来源筛选、request/filter 代次、告警及 5s/30s/回焦对账，`restore.js` 独占初始化 run、待恢复 ID、AG 批次凭据和首窗格焦点；history 仅通过回调读取 startup history，不能写入恢复凭据集合。通过显式回调更新域外缓存，controller 保留导航、菜单、启动/打开动作与模块装配，保留共享 app-state、原方法集以及 stop 代次和凭据回收契约。

`frontend/src/workspace/controller.js` 管理侧栏宽度、收起状态、当前工作目录和顶部提示。默认侧栏宽度为 242px，会话名称最多两行并附来源、状态及未读信息；`sidebar-width` 限制为 220–360，`sidebar-collapsed` 使用 `true/false` 字符串，经共享 preferences 读写。侧栏拖动期间只更新几何与终端 fit，拖动结束、键盘调整和收起操作才保存设置。成功提示短暂显示，警告保持可见。

`main.go` 开启 Wails 无边框模式，保留窗口标题和系统边缘缩放。顶部 `workspace-toolbar` 放置布局菜单及 `status-bar`，后者显示提示、存活终端数、待处理和未读动态。工具栏支持拖动和双击切换最大化，按钮和布局菜单不触发拖动。右上角的 `window-controls` 独立于 `#app`，避免模态框的 `inert` 禁用窗口操作。控件使用和工具栏相同的不透明背景，弹窗遮罩不会改变图标底色。按钮区域拦截冒泡的 `mousemove` 和 `mousedown` 并清除残留的缩放状态，确保贴边点击仍执行按钮操作。关闭按钮经 `runtime.Quit()` 走正常退出流程。

窗口控制器用 `WindowIsMaximised()` 同步还原图标和边缘缩放。Wails v2.14 的无边框窗口最大化后仍检测边缘，控制器在按钮或双击触发时立即暂停 `window.wails.flags.enableResize`，同时清除 `resizeEdge` 和对应的缩放光标。最大化期间在事件到达 Wails 的窗口监听器前拦截延迟启用的缩放，避免启动时序导致首个边缘移动显示缩放光标。系统触发的尺寸变化在首次事件时查询状态，连续事件结束后合并复查。还原时仅恢复本控制器暂停的检测，侧栏和分屏分隔线独立工作。升级 Wails 时需复测四边、四角和顶部拖动，确认这些内部字段仍然适用。

窗格单行标题栏保留产品图标、标题/来源项目、运行状态、原生会话 select、紧凑 Token 按钮和移出按钮。窗格减号图标用于移出当前会话，分屏时同时收起该窗格，终端保持打开。侧栏的 `×` 才会关闭终端连接。select 覆盖范围仅为 identity 区域，由 focus-within 显示焦点；快捷选择器通过 `groupSessionsByProject` 复用侧栏的目录标识、收藏顺序及同名项目区分规则。原生 `optgroup` 仅包含有候选会话的项目，组内按导航顺序展示会话名和 Agent，悬停可查看完整路径。打开会话或身份变化时，选择器与侧栏共用本次导航排序结果，侧栏搜索和仅显示已打开的筛选不影响候选项。尚未配对的 Claude 新终端在项目内按创建时间倒序排在前面，配对后按正常导航顺序显示。只有 select 的选择事件传入 swap，选择其他已占用窗格的会话时交换两边的 runtime token 和原有终端 host，保持目标窗格焦点并同步用量与额度。侧栏选择已打开会话仍定位原窗格。标题栏 `terminal-pane-state` 复用 sessionPresentation 与 Agent 分类，随窗格变化和状态快照更新；换会话时不保留上一会话的状态，仅在终端未退出时提示 CLI 内处理审批/输入，退出优先显示已退出。

自定义通知由 `internal/notify/program*.go` 管理，`state.Store` 使用独立文档锁和原子替换保存 `notification.json`。Claude watcher 的独立 observer 接收每次成功快照（包括首次空快照和只有 waitingFor 变化的快照），失败读取不送入状态机；fetch/observer 通过 fetchMu 排序。其他 provider 由后端更新 worker 按 `Descriptor.hasCompletionSignal` 和明确的 `completionMode` 路由各自成功的内存状态快照（含空列表；失败或缺少快照接口不覆盖通知基线）；`internal/notify` 的完成判定也由该模式驱动，不根据 provider 名称推断。`GetAgents` 不触发通知调用。各来源独立建立启动基线，等待边沿及成功轮次去重，消失不推断完成；runtime token 优先保证 Codex 原生身份接管不重复通知。单 worker、32 条有界等待队列，配置保存成功后替换并取消旧调用、清空旧队列，基线保持；生命周期更换创建新状态机。shutdown 先非阻塞停止通知，释放 launch.mu 后再等待 worker。运行不持有应用生命周期或启动锁，Windows suspended start → Job Object 绑定 → resume 防止派生进程逃离取消范围。stdin JSON、参数数组与工作目录直接交给进程，不经过 Shell；stderr 有界、结果仅内存。公开绑定为 `GetNotificationConfig`、`SetNotificationConfig`、`GetNotificationStatus` 、`TestNotification(event)` 和 `SetNotificationAttention(count, waiting, force)`。前端独立 `notifications/settings.js` 使用 generation 防止关闭或重建后写入旧面板，打开设置期间轮询结果，关闭时停止。协议、观测限制和 Python/Go 示例见 [自定义通知程序](custom-notifications.md)。

窗格标题栏 Agent 图标使用 HTML drag/drop 在现有可见分屏间移动会话。pane controller 保存本次拖动的源窗格和 runtime token，仅接受自身发起且源会话仍存活、仍占据原窗格的拖动；drop 复用 `showSession(..., { swap: true })`，交换已占用窗格或移入空窗格，保留终端 host 并同步焦点、用量和尺寸。外部拖入不接管；dragend、布局切换、源身份变化、退出或 stop 清理反馈。目标窗格高亮不截获指针，不改变布局模式。

搜索和「已打开」是 session controller 内的临时导航状态，只筛选缓存的历史与临时行，不额外请求历史、不改写 provider 基线，也不减少 pane controller 的运行会话选项。搜索匹配会话名/项目目录，结果强制展开但不改写用户的折叠集合；未匹配的历史仍保留身份和名称，用于恢复与状态通知。主会话处于已打开状态时，其已关闭的审核子会话在折叠项目（眼睛开启）与「已打开」筛选下也会随主会话一并保持显示（不计入已打开终端数；关闭全局眼睛或关闭主会话后按常规折叠）；通过 `closeRealSession` 关闭处于已打开状态的主会话时，经严格身份归属核验（跳过已 `/new` 切换或状态模糊的终端）连带关闭其存活的关联审核终端（保留审核关系与历史并提示数量），而审核子会话仍可单独关闭且不影响主会话。归档仍使用原有 hidden 语义，独立 dialog 具有背景 inert、焦点循环、Escape/遮罩关闭和来源按钮焦点恢复，搜索不改变来源筛选后的归档总数。

账户额度剩余条形位于侧栏底栏，设置和归档位于其下方；Antigravity 的第三方分组仅在详情显示，底部摘要、tooltip 和可访问名称均不展开该分组，未知分组继续保留；详情保留原环图，从底栏左边缘向上展开，更新提示另起一行。fitPanel 按 footer 顶部与侧栏顶部之间的实际空间限制详情高度，并随内容渲染、窗口 resize 和 footer ResizeObserver 更新，stop 负责清理监听。侧栏收起时额度摘要随之隐藏。账户额度是独立可选的 `QuotaProvider.AccountQuota(ctx)` 能力，由 `GetAccountQuota(provider, force)` 暴露；不能混入会话/项目的 `UsageProvider` Token 统计。Go 缓存按 provider 合并并发查询，Claude/Codex 的自动刷新与缓存间隔统一为 15 分钟，失败后的自动重试也是 15 分钟；AG 通过独立 `quota:changed` 推送，不启动 15 分钟定时器，保留切换来源、焦点和手动补读；手动刷新最小间隔仍为 30 秒，前端计时器在当前 Agent 查询完成后重新计时；失败最多保留 1 小时的旧数据并标记 `stale/readAt`，确认非订阅登录或已退出登录时清除旧窗口。缓存只在内存中。前端 `quota/controller.js` 使用 `quota-source` 偏好（`auto/codex/claude`），由现有 `SetPreference` 写入 `preferences.json` 并在启动读取后恢复；缺省或未知值按 `auto` 处理，不自动改写。`auto` 以存活的 `state.activeToken` 对应 terminal.provider 为准，跟随聚焦窗格，临时 Codex token 同样适用；无活动窗格时隐藏额度摘要并停掉轮询。固定 `codex/claude` 与会话焦点独立，无活动窗格也显示并查询；选择器在详情顶部，选择后立即生效并自动保存，保留弹窗展开和刷新入口。显示名称、详情、刷新与轮询始终使用所选来源，错误或未登录不会切换来源；迟到响应只能填充对应 provider 的缓存。这里只选择本机 CLI 当前登录账户的额度，不识别转换程序内其他账户。圆环彩色弧线使用已用百分比作为 dash 长度，不使用 dash offset，从 12 点方向顺时针增长；灰色轨道表示未使用额度，数字仍显示剩余百分比；均匀使用参考值为 `(resetsAt - now) / windowMinutes` 对应的剩余时间比例，参考刻度位于已流逝比例的位置，对应均匀使用时彩色弧线应到的位置，悬停和详情显示应已用百分比。缺少有效时长/重置时间或窗口已过期时隐藏刻度；每分钟仅在前端更新刻度和参考说明，不额外请求额度，隐藏、API 模式或 view stop 时清理本地计时器。

Codex 额度查询复用本实例共享原生 app-server 的短生命周期连接，仅发送 initialize、account/read（不主动刷新令牌）和 account/rateLimits/read；优先多 bucket 响应中的 codex 窗口，缺失时兼容 legacy，额外 bucket 保留 scope 并只出现在详情中。按照 `windowDurationMins` 识别 300/10080 分钟，不猜 primary/secondary 的时长。Claude 使用独立内嵌 SDK quota helper 和用户安装的原生 CLI，只发送 get_usage control，异步输入不 yield 任何用户消息；禁用持久化、项目 settings、用户/项目 hooks 和 MCP，不使用会跳过订阅 OAuth 的 `--bare`，不直接读取认证文件。SDK 固定 0.3.293，实验性接口/响应不兼容时返回不可用，无 slash prompt 或私有 HTTP fallback；helper 源码在 `frontend/src/native/claude-quota*.js`，构建脚本同步生成 `internal/provider/claude/claude_quota_helper.cjs` 及 `docs/claude-quota-third-party-notices.txt`。

额度 helper 有内部 15 秒 watchdog、Go 20 秒外层截止、SDK graceful cleanup，并在 Windows Job Object 下运行。启动 gate 在分配 Job 后才放行，关闭 Job 时清理全部后代；shutdown 取消应用生命周期中的查询。`go test -tags integration ./internal/provider/... -run TestQuotaHelperWindowsProcessLifecycleIntegration -v` 使用真实 Node/SDK 和假 CLI 验证成功、取消及强制杀 helper 时无孤儿进程，不访问真实用户账户。

Codex 重置卡通过官方 `account/rateLimits/read` 的 `rateLimitResetCredits` 读取。背景额度查询继续设置 `excludeResetCreditDetails:true`，保留可空摘要；仅用户点击「查看重置卡」或确认使用后的必要读取设置 false；详情展开、切换来源、普通额度刷新与轮询均不触发明细读取。普通额度读取成功后移除旧的非 pending 卡片详情与 offer，用户需要时再次点击查看。`availableCount` 为服务端总数，`credits:null` 表示只有计数，空数组表示没有返回明细，明细可能被截断；缺少摘要不当作零张。界面仅给 available、codexRateLimits、未到期卡提供使用按钮，未知类型/状态不推测。标题和描述以 textContent 渲染。Go DTO 深拷贝包含到期时间指针的卡列表。

新增 `GetCodexResetCredits()` 和 `ConsumeCodexResetCredit(offerToken, creditId)` 绑定。`ResetCreditService` 在内存中保存随机 offer token，绑定服务返回的 accountId/workspaceRouting 账户和来源指纹；不返回或持久化账户标识、邮箱、卡片明细或幂等键。缺稳定账户标识时仍展示，禁用消费。首次消费重新核对账户与卡片，调用官方 `account/rateLimitResetCredit/consume`；显式确认后生成一次 UUID 并固定 creditId，不能自动降级为另一张。unknown 结果保留原 UUID；人工核对同一请求时不要求原卡仍在可用列表，alreadyRedeemed 视为幂等成功。相同账户存在未知请求时重新读详情返回原 token，不另发新消费。确定 outcome 与刷新结果分离，刷新失败不能将已成功消费改为未知；已完成 token 回放只读最新额度，绝不回放旧快照或再次消费。noCredit/nothingToReset 按官方结果显示。

详情读取、消费与消费后读取共用 `QuotaCache` 的 provider 锁，显式读取绕过普通缓存节流；消费失败或刷新失败标记旧读数不新鲜并移除旧卡信息。前端以 provider revision 防止旧查询回写，旧请求完成仍清理 loading；在使用中禁用消费按钮，不自动重试。关闭弹层、切换来源和停止界面都会取消未确认的动作。结果未知的核对能力仅限本次应用生命周期；应用重启使旧 token 失效，不自动恢复或重试，重新查询并由用户再次确认。公开协议的读取与消费不是原子操作，不能完全排除外部客户端恰在最后核对与消费之间切换账户；验证和测试不消耗真实卡片。

Claude `settings.disableAllHooks` 禁止用户/项目/插件 hooks 和 status line，但管理员托管策略中的 hooks 仍受 CLI 自身规则约束。设置 `CLAUDE_QUOTA_NATIVE_INTEGRATION=1` 后运行 `TestClaudeNativeQuotaControlIntegration`，可用已安装 CLI、临时 HOME/config、假 API key 和 loopback HTTP 验证原生控制接口不会调用模型；此测试不验证真实订阅账户的返回值。

`QuotaSnapshot.authMode` 显式标识已确认的 API/订阅模式。Codex 只在 account.type 为 apiKey 时确认 API；Claude 使用 SDK 初始化的 accountInfo 元数据确认已知 API key 来源或云 API backend，未知来源、未登录及单独 rate_limits_available=false 不作为 API 证据。已确认 API 返回 unsupported 并保留提示；Go 对非 force 查询直接返回缓存，前端停止该 provider 的轮询，焦点切换不重复启动 helper。手动 force 查询仍遵循 30 秒最小间隔；刷新失败保留停查状态，成功识别订阅或其他登录状态后退出 API 停查。暂停状态只在内存中，重启应用会重新识别；当前短生命周期查询不监听登录变化，切换登录后需点击手动刷新。

任务栏角标由独立 `notifications/controller.js` 记录 canonical 完成会话身份集合，通过串行、合并最新组合快照的 `SetTaskbarStatus(count, attention, force)` 写队列同步；`SetCompletionBadge(count, force)` 仅保留旧调用兼容。等待状态由 agent controller 复用 `classifyAgent(id) === 'blocked'` 派生，不把失败、中断、执行或未知状态当成等待。任一会话等待权限批准或用户输入时优先显示红圆白色叹号；窗口聚焦和查看会话不清除尚未解除的等待，全部等待解除后恢复未查看完成数字。关闭标记在首次 dismiss 前设置，运行 token 和原生 ID 都参与关闭过滤，防止迟到状态残留；已退出的终端不触发等待角标。

完成计数不使用包含普通会话结束的 unread 总数。Codex 完成事件直接携带原生 sessionId，临时身份确认和 `/new` 不把旧会话未查看状态迁移到新会话。只有文档可见且有焦点、当前 active token 对应的会话才视为查看；激活时同时清除 runtime/canonical 未读，主动关闭在移除映射前清理。计数和等待状态只在内存中，不请求新的任务或账户信息。

自定义通知额外订阅 `attention_changed`，由同一前端串行同步器调用 `SetNotificationAttention(count, waiting, force)`。此 count 为 canonical 完成集合与全部 `unreadSessions` 的去重并集，包含普通会话结束未读；任务栏仍用原来的完成计数。`internal/notify/program_attention.go` 保存最新三元组，独立单槽合并状态，不受 32 条普通 FIFO 容量限制；普通事件与状态交替处理，active→clear 优先。force 重新执行幂等核对。Configure 取消当前调用、清空旧队列，通过执行锁等待旧调用退出，旧目标退订/迁移先清除，再同步最新真实状态；调用时不持有状态或 App 生命周期锁。Close 等 worker 停止后用独立最多 3 秒 context 最后清除一次；配置/关闭通过 configMu 串行，重复 Close 不重发。旧三类事件默认值不变。灯脚本只在设备状态不匹配时写一次 16 字节 Report 1，正确映射 response[11]→command[7]，单元测试使用 fake，不读本机设备。接入和限制见 [Magic Bay Light](magic-bay-notifications.md)。

原生 `internal/notify/taskbar*.go` 使用固定 `ClaudeSessionManagerWindow` 类名与当前 PID 定位主窗，按需在同一锁定 OS 线程创建/释放 COM ITaskbarList3，调用 SetOverlayIcon，位图与 HICON 在调用后释放；完成数为零且没有等待时清除。只有成功调用才更新完成数、等待标记和窗口身份缓存；有数字或叹号期间每 15 秒检查主窗/Shell HWND，未变化不调用 COM，变化或失败时尝试重新应用，均清零后停止检查，shutdown 清除并结束。等待期间仍保留最新完成数量，辅助说明也包含被叹号遮住的完成数量。Explorer 重启恢复为 best-effort，未侵入 Wails WndProc；小任务栏图标模式可能由 Windows 忽略 overlay。Windows 原生隔离检查：`go test -tags integration ./internal/notify -run TestTaskbarBadgeNativeIconCOMAndResourcesIntegration -v`，使用隐藏的本进程窗口验证 COM、数字/叹号图标和 100 次更新的资源释放，不读取应用状态或真实 agent。主窗与任务栏基础图标由 `internal/notify/window_icon*.go` 跟随 Windows 注册表 `Themes\Personalize\SystemUsesLightTheme`（回退 `AppsUseLightTheme`）通过 `RegNotifyChangeKeyValue` 实时响应深浅切换并经 `WM_SETICON` 按当前 DPI 缩放应用内嵌的 128×128 `one-night.png` / `one-white.png`（退出或切换后释放旧 `HICON`）；前端侧栏搜索框 `.search-brand-icon` 则反向跟随应用内 UI 主题（日间用暗色 `one-night.png`、夜间用亮色 `one-white.png`，由 esbuild `--loader:.png=dataurl` 内联至样式表）。

新审核的 `ReportPath` 固定为 `<工作目录>/.theone/reviews/<审核ID>/report.md`，空字段的旧记录继续使用应用配置目录中的 `review-materials`。`internal/app/review_materials.go` 保留后端记录与旧报告位置的选择，`internal/reviewfs` 专职校验项目内路径、报告字节及 Windows 目录 handle，逐级相对打开，拒绝应用子目录和目标文件的重定向；操作后核对卷号/FileID，避免目录改名或 junction 替换改变读写目标。新报告的原生回复 fallback 独占创建，不覆盖已有报告。`SaveReviewFeedbackFile` 先核对所选报告版本与原始文件（正文比较去除 BOM，实际文件 hash 包含 BOM）。待回传意见默认留空，此时返回原始报告文件而不复制；填写时按完整确定性正文前 12 位短 hash 保存项目内补充文件，仅含报告位置、版本及用户意见（不再向正文注入 SHA-256），既有同名文件须核对字节。准备文件不建队列、不创建 FileTask、不外发；前端报告为可展开只读预览，意见为独立空文本框，随后预填通用文件指令面板，默认只读报告并反馈核对结果，最终点击才发送。`ExpectedHash` 使文件选择或反馈确认后的改动必须重新确认。审核面板显示原始报告位置及精确匹配父会话、原始报告路径或本审核目录补充文件的投递状态。

「发起审核」的复用模式从已保存的审核关系筛选同一原会话和目录下的审核记录。临时 runtime token 用于定位已打开的终端，投递目标取已确认的 `ChildID`。`SaveReviewContinuationFile` 校验当前原会话并在项目审核目录保存本轮材料，继续使用审核记录派生的报告路径。复审的 FileTask 持久化可选 `ReviewID`，准备及发送时校验审核关联、目标目录和材料版本。Codex/Antigravity 复用文件指令的确认及接收记录，Claude 通过剪贴板交付材料。恢复关闭的审核由用户在发起面板触发，恢复和发送分别确认。

审核交接的正文、报告版本指针及旧反馈 journal 由 `internal/state/review_workflow.go` 与 `reviews.json` 管理。旧 `QueueReviewFeedback` 独立兼容：`queued` 尚未外发可取消；provider 写入点先持久化 `dispatching`，回执记 `accepted`，回执未知记 `unknown`，不自动重发。旧 Codex worker 继续使用跨进程 `.review-dispatch.lock` 和历史核验后的一次恢复；Claude/AG 旧记录只保留待发送。worker 在启动时先通过共享的 `internal/winwatch.WatchDir` 同步注册 Windows `ReadDirectoryChangesW` 监听，再做一次队列扫描；没有 queued 时不启用周期读盘或投递锁，`reviews.json` 的外部变更和本地已持久化入队（即使材料失败）会唤醒。实际扫描用短 `.reviews.lock` 保护一致读快照，避免 Windows reader 和原子替换竞争；有 queued 时只按本地 wake 或 1 秒重试，合并自身写入产生的通知，监听失败时退避重建并临时对账。真正派发仍在 dispatch lease 中重新读盘，发送前 CAS 复核关系、删除与状态。报告捕获、入队、取消、确认恢复尝试、每个已持久化投递阶段及恢复未知状态均发出对应 reviewId 的 delivery 事件；目录扫描复用短读快照比较各 review 的精简投递视图，跨进程写入亦可推送且未变记录不重发。旧待发、发送中和未知结果不能被新历史截断，同份旧反馈会阻止生成新反馈文件，提示先取消或核对。新 Codex/AG 文件回传不调用该旧队列，也不恢复或重启目标。文件任务的准备、发送、取消、回执推进及崩溃恢复均在成功写入 journal 后发出 targetId 事件；共享目录监听只看 file-tasks.json，短文档锁内读取并比较精简视图，不取得投递 lease 或扫描 transcript。弹窗不再无条件每 2s/1.5s 轮询；仅显示 AG submitted 未决记录时按需退避查询回执，一旦终态、关闭或更换目标就停表。详见 [交付说明、报告与反馈](session-review.md#交付说明报告与反馈)。

本地文件指令由 `internal/app/file_tasks.go` 提供四个文件操作绑定，`internal/state/file_tasks.go` 管理 `file-tasks.json` 和外发 journal，前端内部确认面板为 `sessions/file-instructions.js`，由审核报告回传与复审入口打开。文件承载任务，短句包含绝对路径与唯一任务 ID（文件字节 hash 仅在后端 `ExpectedHash`/journal 内部校验，不暴露给对话短句）；目标必须已经打开，不恢复或新建终端。同一个会话每次新任务使用新 ID，重复确认同一 ID 不重发。Codex 复用原生 sender，写入前的确切 PTY/revision 检查只尝试取得 Manager 锁，忙则拒绝，避免 native gate/referenceMu 与更新关闭的锁反转。AG 的 `provider/antigravity/file_input.go`、`file_process_windows.go` 和 `file_receipt.go` 分别核对 fresh 身份、由状态助手祖先观察的 PID/创建时间/CLI 路径/ConPTY 根，以及精确原生 user-message 回执。`terminal/file_input.go` 将人工输入与有条件 paste/Enter 串行；AG 输入区就绪声明只用于当前一次发送，`submitted` 不等于 `accepted`。详情及真实隔离 AG 集成条件见 [本地文件指令](session-review.md#本地文件指令)。

审核面板的「读取最近结果」通过 `ReviewTextSource` 分别读取各家最近回复。AG 适配在 `internal/provider/antigravity/review_text.go`，与文件投递回执共用已知 UUID 的有界 JSONL 尾部读取；只取已完成的 `MODEL / PLANNER_RESPONSE` 正文，按 step index 选择最新记录，排除用户、工具、思考及未完成记录。原生提取最多 32 KiB，审核摘录最多 8 KiB，均保持 UTF-8 字符完整。前端显示具体读取错误及空结果提示，迟到读取不能覆盖用户编辑或已提交内容。

前端目录：

- `app/bootstrap.js` 统一创建 controller、DOM、Wails 订阅边界和生命周期；`app/events.js` 是零依赖前端领域事件总线，订阅按注册顺序同步执行并隔离各自同步异常/异步失败，stop 统一释放，restart 重新订阅；旧订阅及旧异步失败不回写新生命周期，状态推送使旧 GetAgents 在途读取失效，重新启动建立新完成提示基线。状态广播与命令分离：终端激活/退出/释放、身份配对、未读、窗格、审核和各失效事件按主题联动；打开、聚焦、关闭前确认、原生身份配对的关键顺序保持显式同步编排。外置前端开发模式由 `internal/app/dev_assets.go` 的 `ConfigureDevFrontend`（包级函数，不新增 `*App` 导出 Wails RPC 绑定）按 `THEONE_FRONTEND_DIR` 解析目录，校验 `index.html` 及其引用的本地脚本/样式资源可读且非空后（保留无外链自包含 HTML 兼容），以无缓存 `Handler`（基于 `os.DirFS` 按请求读取并即时关闭句柄，规避 Wails `NewAssetHandler` `Open(".")` 在 Windows 泄漏目录句柄同时保留 `/wails/runtime.js` 与 `/wails/ipc.js` 注入）覆盖内置 `embed.FS`（无效或依赖缺失时安全回退）；未设置环境变量时不启动外置资源服务与文件监听。启用后在 `Startup` 复用 `winwatch.WatchDir` 同时监听 `main.css`/`main.js`/`index.html` 与父目录目标名，经 75ms 尾沿防抖校验入口依赖完整非空后按 SHA-256 哈希分流：仅 `main.css` 内容变化推送 `dev:css-updated`，`main.js` 或 `index.html` 内容变化推送 `dev:reload`，整目录改名/替换后自动释放旧句柄、重绑新目录并按差异同步；`frontend/scripts/watch-frontend.js` 在首次 esbuild 构建无错后再写入 `dist/index.html` 并持续监听同步 `src/index.html`；前端 `app/dev-css-reload.js` 在收到 `dev:css-updated` 后插入带时间戳的新 `<link>` 并在 `load` 后原子替换旧样式表、重算行内元信息/审核连线/窗格尺寸，收到 `dev:reload` 时防重入地先取消挂起样式替换、落盘偏好再执行受控 `location.reload()`（`stop()` 可中止在途重载）。
- `terminal/` 处理 xterm、输入、粘贴、resize、主题和 terminal token。
- `agents/` 处理状态分类、完成边沿、未读徽标和提示动画。
- `sessions/` 处理项目入口、会话列表目录分组、折叠、归档、恢复和新会话 FIFO 配对；`pairing.js` 和 `view.js` 保持纯逻辑/DOM 边界。
- `settings/` 管理 UI theme、界面动画、terminal theme、Shell 和设置菜单异步构建。
- `updates/` 管理检查/可用/应用状态机、进度和更新菜单。
- `quota/` 管理可选择来源的账户额度摘要、详情环图、刷新缓存与详情提示。
- `state/` 是共享业务 state 的唯一来源；controller 不复制 active token、pending 或各类 Map/Set。
- `styles/` 按 tokens、base、sidebar、menus、quota、terminal 分层；`style.css` 仅负责导入。
- `frontend/wailsjs/` 是提交到仓库的 Wails-compatible wrapper，`frontend/src/api/backend.js` 是前端唯一绑定边界。

「设置 → 外观」的动画开关使用 `ui-animations` 偏好（`true/false` 字符串，缺省开启），沿用共享缓存与 Go 校验后写入 `preferences.json`。初始化时仅恢复，不回写缺省或未知值；切换后立即更新根节点 `data-motion`。`styles/base.css` 对应用界面及挂在 body 下的浮层统一停用 CSS animation/transition，应用开关是唯一依据，不读取或跟随系统减少动态效果设置；xterm 内部的原生终端内容与光标仍由 xterm 控制。关闭动效不改变菜单定位、焦点、选择和状态文字。前端设置测试覆盖切换、停止/保存与全新缓存/控制器恢复，Go 测试覆盖布尔值校验及完整 shutdown/startup 配置恢复。

事件路径：

```
ConPTY -> runtime term:data/term:exit -> terminal controller -> xterm/session UI
provider.EventSink -> App eventDispatcher -> agents:update / history / usage / quota / delivery
Wails start 订阅（按代次） -> 对应 controller / app/events.js
frontend domain bus -> terminal/session/agent/pane/review/usage/quota 状态广播
agents:update -> agent controller（同步身份配对后状态差分） -> badge/unread/toast
window resize -> terminal controller.resizeActive -> TermResize
update state/progress -> update controller -> settings menu
```

## 关键维护边界

终端路径链接使用 xterm 原生文件链接与当前显示行的本地路径识别。左键点击只显示路径菜单，选择动作后才调用 `OpenTerminalPath(dir, target, action)`。相对路径从会话目录解析，含空格的路径文字可用引号或反引号包住。Go 校验本机盘符和目标是否存在，复用资源管理器打开目录。普通文件按 Windows 默认方式打开。带行号的文件链接使用 VS Code 定位，行号范围跳到起始行。原生文件链接上的 `L316` 这类标签可补充目标里的行号。

### Terminal 并发与 token

统一身份使用 `SessionRef{Provider, ID}`，`EncodeKey`/`DecodeKey` 集中处理内部键。Claude 保留旧裸 ID，Codex 内部键为 `codex:<UUID>`；列表的 `id` 是内部键，同时返回 `provider` 与 `rawId`。收藏、别名、隐藏、打开清单和前端 Map 均使用内部键，CLI 参数只使用已验证的原始 ID。其他 provider 的内部键可转义编码，但是否允许恢复由注册中心与该 provider 校验；adapter 输出的启动命令/参数必须适合公共 Shell 渲染边界，不能把内部键或未经校验的输入拼进命令。

顶部来源筛选使用共享 preference key `session-provider-filter`，值是排序去重且非空的 provider ID JSON 数组。`ListSessionsForProviders` / `ListHiddenSessionsForProviders` 在 registry 调用历史 adapter 前筛选来源，并返回 `sessions`、`succeededProviders` 和 `warnings`，空选择或未知 provider 返回错误。普通历史查询合并已选、已打开和待恢复来源；Codex 临时终端无须为此查询历史。`ListSessionsForProviders` 和启动恢复批次从同一次目录查询返回普通 `sessions` 与 `archivedSessions`。前端按来源更新成功结果并用固定顺序合并，失败来源保留已有记录和该来源的提示。三个来源共用刷新队列，变更和手动重试仅强制重读相关来源，在途查询结束后合并补刷。普通对账间隔为 30 秒，Claude 有待配对的终端时每 5 秒核对，窗口回焦会补查超过 10 秒的快照。Claude 在 catalog 自身 projects 根目录递归监听 .jsonl 变更，300ms 有界合并窗口内仅失效快照并发送 history/usage 事件，不在回调中扫描目录。未创建目录、注册失败或监听中断时静默保留原对账，30 秒后尝试注册；成功重建时补查遗漏变更。Codex 的目录事件、Claude 已观察交互会话的身份或名称变化以及 Antigravity 状态行确认的身份或标题变化都可触发刷新。未变化的结果不重绘。归档筛选和显式归档查询只使用已选来源。`GetOpenSessionRefs` 由 Go 解码 canonical key、校验注册 provider，返回结构化身份，前端不解析内部键。Claude 基线按 provider 保留，仅成功查询更新；新建 Claude 前先读取历史基线，失败则不启动终端。catalog 的 `SnapshotWithWarnings` 将快照和有效性一起读取，缓存失败不会被误当成成功空列表。普通和归档请求使用请求序号，筛选改变和 stop 会使旧响应失效；晚到响应不能配对、渲染或覆盖提示。

新建 Codex 使用 `new-codex-*` runtime token，不进入 Claude 目录配对或公开 AdoptSession。观察器关联 `thread/start` / `thread/resume` 的请求与成功响应，取得权威主线程 ID；请求 ID 保留 string/integer 区别，resume 校验预期线程，递增序号拒绝乱序旧响应，子线程和 ephemeral 标题辅助线程不覆盖主线程。ID 分配与原生可恢复分开判断：`RestorableSource` 批量通过官方历史确认保存，成功 resume 也可直接确认。已确认 ID 不反复查历史；首次 turn 的开始/完成使负缓存失效，关闭前以 3 秒上限强制刷新未确认身份。历史查询显式包含 cli/vscode/appServer，并用空 modelProviders 数组包含自定义模型来源。

App 的 `identityReconciler` 合并唤醒，按生命周期保存 Claude 审核待确认记录、Codex 成功绑定证明与待重试状态。只有存在未确认身份或失败的确认工作时才查询原生历史；启动时初始化一次审核索引，之后空闲不重读 reviews.json。历史查询在 launch 锁外，提交时复核生命周期、Manager 精确 PTY 实例凭证及 Codex observation/revision；Manager lifecycle 锁先于 provider identity guard。同步核验早于 PTY 注册的启动回复也在 launch 锁外执行。误标的其他 Agent runtime 不可被绑定或取消绑定；只有精确原生保存确认与本地快照保存均成功才投影 `restorable=true`，隐式 canonical 回退及未成功持久化的绑定不能作为证明。Manager 保留 PTY token，恢复清单写 canonical `codex:<UUID>`。`/new` 切到未保存线程时，以空绑定显式禁止旧 token 回退进入恢复清单；新的历史确认后再绑定。前端同步正式行和标题，历史尚未返回时使用正式 fallback 行，失败/未保存时保留等待行；状态使用 canonical 行身份，Token 仍按 runtime token 查询。恢复 token 被原生切换后，旧历史的显示、打开、关闭和重命名都检查终端归属，避免作用到新会话。

Claude watcher、Codex 和 Antigravity 通过 `provider.EventSink` 向各生命周期独占的 `app.eventDispatcher` 发出类型化失效通知；容量为 1 的 wake 与各领域的 dirty set 独立合并，停止/旧代次不发送。`GetAgents` 和状态推送只读取内存快照，不发起 CLI fetch、目录查询、审核 JSON 读取或绑定写入。Shutdown 固定原生身份（seal）后释放 launch 锁，使用独立有界 context 同步 force 对账，复核退出代次后持久化并关闭 PTY。更新在锁外预确认，但保留 Manager 的最终 save-first capture 事务：保存成功才 seal，失败不终止 PTY 或丢弃在途原生回复，恢复后台对账。最终事务仅在必要时重新确认晚到身份。原生重命名仍使用 `RenameProvider`：Claude 调用内嵌 SDK 的离线 `renameSession`，Codex 调用 `thread/name/set`，成功后刷新缓存。原生名称不被本地 alias 覆盖，普通归档仍保留 hidden 语义；审核原生删除使用独立流程。依赖、打包和独立集成测试见 [原生重命名](native-rename.md)。

普通消息保持原始内容与顺序，只添加/去除换行 framing；原生会话宿主仅为托管的初始化、新建和首次恢复请求补充协议能力或项目目录，保留其他字段和工具，接管自有 item/tool/call 并回答；观察器接收副本，不回答审批或用户输入请求。转发器只绑定 `127.0.0.1:0`、使用 256-bit 随机 bearer、拒绝浏览器 Origin 和第二客户端。凭据仅加入该 PTY 环境，大小写不敏感地替换同名环境变量，不写入父进程环境、日志或状态文件。`LaunchSpec.Env` 与 `Close` 将单条上游连接/relay 作为终端专属资源交给 Manager，启动失败时 App 清理，成功后 reader 退出、替换、Kill 和 CloseAll 均由幂等 `ptyRef.Close` 清理。共享 server 的运行期由应用控制，启动 context 不从属于单个等待者或 Wails context；single-flight 合并并发启动，一个查询取消不会杀掉其他终端。Shutdown 先 seal 禁止服务重启、确认并持久化身份，关闭终端后再关闭共享服务；更新走同一顺序，替换失败后允许下次连接重新启动服务。Windows suspended start → Job Object → resume 管理整个进程树。服务退出时旧连接失效，不自动重放 turn/start；新连接可创建新 generation。启动与关闭由 App launch 锁串行。

中继双向单条 JSON 消息上限统一为 64 MiB，以容纳超过旧 16 MiB 上限的远程 `plugin/list` 目录响应。stdio 读取为 LF/CRLF 结束符额外预留两个字节，结束符不计入消息大小；超过 64 MiB 的消息仍关闭专属传输。回归测试覆盖大目录原样转发、64 MiB 临界消息、后续消息 framing、反向大消息及超限关闭。

Codex `thread/status/changed` 映射 active/idle/systemError/notLoaded 与审批/输入标记，`turn/completed` 保留 completed/failed/interrupted。断线显示 unknown，只有显式 completed 才产生成功提示；Claude 原有状态推断不变。Claude/Codex/AG 状态统一推送 `agents:update(list)`，只有状态列表一个参数；Codex 通过 runtimeToken 更新临时行，外部终端不猜测。

领域事件契约（状态投影、快照失效与已确认的业务事实均不授权恢复、投递或审批）：
- `agents:update(list)`：纯状态投影；统一通知桥保留 Claude 每次成功采样的顺序与初始基线，其他具备完成信号且声明有效完成模式的 provider 接收各自成功的状态投影；AG 不推断任务成功。
- `sessions:history-changed(providerIds)`：按来源合并的历史失效。
- `usage:changed([{provider,runtimeToken?,sessionId?}])`：按来源和具体身份合并的用量失效（canonical sessionId）。
- `quota:changed({provider,revision})`：独立账户额度事件；每个来源只发送最新版本。AG 快照额度改变及终端移除均独立发射，未改变状态不需要状态事件。
- `delivery:changed({kind,targetId?,reviewId?,reportId?})`：`review_feedback` / `file_instruction` 是按类型和目标合并的持久化流程失效；`review_report` 是报告校验后新版本持久化成功（含跨实例先手写入后的本实例首次观察）或审核报告/反馈实际回传原会话成功（`feedback:<taskId>`）的独立交付事实，按审核 ID 和交付 ID 去重，不由 `agents:update` 推断。启动补存历史回执不播放交付动画。报告目录观察随审核日志 worker 的生命周期取消，常规运行依赖文件变更通知，只有注册或 I/O 失败才低频重试，详见 [自动确认报告交付](session-review.md#自动确认报告交付)。
- `identity` 为内部领域事件；AG 的首次审核原生身份观察仍在回调边界同步持久化，即使终端立即关闭或 WebView 已停止也不会丢失；其余身份确认唤醒独立对账器。

Codex 的 `thread/tokenUsage/updated` 只使对应 runtime/session 用量失效，不再触发全量状态更新或恢复对账；早于身份回复的可用数据按确切线程回放，切换身份清除旧用量，断线标记 stale。前端只刷新匹配的可见窗格，在途事件合并为一次后续读取，拒绝旧身份响应；隐藏窗格在再次可见时按需补读。5 秒定时器仅处理非推送型用量，Codex 保留激活、窗格变化和显式刷新入口，不再做 5 秒盲读。Claude 目录失效事件按来源刷新可见用量与项目汇总，仍保留 5 秒兜底以适应目录监听不可用和未观察到的变更。

Codex 用量只采用 `thread/tokenUsage/updated` 的累计 total 与最近 last 快照，重复事件替换而不累加。input 已含 cache read/write，适配时扣除缓存部分得到普通 input；reasoning 是 output 的明细，不额外加到总量。校验非负、分类范围、必需字段和 total=input+output；异常保留旧快照并标旧。模型请求数、缓存层级和项目总量不猜测；Codex 不进入 Claude project prefetch/cache。新开终端时，快照缓存以 1024 项为收敛目标，优先清理最旧的非活动项；活动终端保留，应用重启后不宣称旧快照可用。公开 thread/read/resume/Turn schema 没有历史 usage 字段，0.161.0 的合成历史恢复实验未回放旧 token 事件。

跨 Agent 拖入会话引用统一通过 `ExportSessionReference(token, key, sourceDir, sourceName)` 实现：后端从 `terminal.Manager.Dir(token)` 获取存活目标终端的权威工作目录，通过各 provider 的 `ConversationReader`（Claude 内置 SDK `export`、Codex 单连接分页 `thread/turns/list`、Antigravity 本地 `transcript.jsonl`）纯本地提取多轮纯文本对话并按首尾预算生成带轮次目录的 Markdown 快照，经 `reviewfs.WriteRef` 相对句柄安全写入 `<targetDir>/.theone/refs/<provider>-<id>.md`（同时确保 `.theone/refs/.gitignore` 为 `*`），前端以 `[引用 Agent「名称」(ID) → 路径] ` 插入目标终端草稿而不回车，拒绝自身引用与晚到粘贴。后端仍保留原有 Codex `ReferenceCodexSession(token, key)` 与 `theone_threads` 动态工具宿主能力（锁序保持 gate → referenceMu → registry/observation mutex）。详见 [拖入会话引用](session-references.md)。

Codex 的一次性元数据请求统一经 `CodexRPC.withSession` 建立连接、超时、initialize/initialized 与关闭；元数据 reader 持续丢弃无 ID 通知，目录长连接使用独立通知流并复用同一握手。重置卡仍区分连接/初始化及业务失败，不自动重试。

Codex 历史读端有 10 秒缓存，失败时保留最后成功快照并记录诊断。单次完整分页有 15 秒时限、重复 cursor 防护和有界 JSON 消息。共享 app-server 每代复用一条独立的目录监听连接，连接建立和重连后校准目录，会话变化使缓存失效。在途读取按请求时的缓存代次保存，后续读取能看到期间到达的失效信号。另一个 app-server 写入的变化由回焦或定时对账读取。只启动/关闭本应用自己的原生 app-server，不调用全局 daemon stop，不解析 Codex 私有 SQLite/JSONL。App 生命周期 context 在重启初始化/Shutdown 时取消，停止在途读请求。缺失 CLI、异常响应和启动失败不创建新终端记录。

`ptyRef.Close` 是幂等的；Write 和 Resize 在底层调用期间与 Close 互斥，唯一读协程允许 Close 并发中断阻塞 Read。Windows ConPTY 宿主启动时必须取得独立进程观察句柄（取不到则回收 PTY 并报错），在子进程自然退出时立即接收完整 32 位退出码（含 259；若读码或观察异常则保守按未知退出码关闭），记录退出态后即刻从存活查询与恢复清单中排除，同时短暂排空末尾输出后再关闭 PTY 并随 `term:exit` 透传 `ExitInfo{code, hasCode, killed}`；`Kill`/`CloseAll` 立即取消观察且不阻塞关闭。Manager 用独立 lifecycle mutex 串行 Start/Kill/CloseAll 与通用身份绑定，map/dimension/callback 由自身锁保护。App 保留 AG/Codex 退出引用各自的合法性谓词；更新 capture 在 Manager.lifecycleMu 内、mu 外进行，不重入 Manager。

Start 采用“新 PTY 成功后再替换旧 PTY”；同 token 并发启动不会泄漏。旧 reader 退出时必须做 identity check，不能删除替换后的新实例或误发旧 Exit。`OpenIDs` 排序并过滤 `new-*`、nil、closed 与已记录自然退出的实例。

前端新建会话先使用 `new-*` token。真实 JSONL ID 出现后，session controller 按目录 FIFO 建立 `realToNew/newToReal` 映射，并更新临时终端标签。关闭或归档映射会话时先把真实 ID 加入 `closedTokens`，再关闭临时 token；重新打开真实 ID 时由 openTab 清除该抑制，避免永久屏蔽 agents 完成事件。

### Agent watcher

Watcher 的 Start/Stop 可以安全重复；每次启动创建新的 child context、cancel 和 done channel。FetchFull 使用传入 context 和 10 秒超时，Stop 可以取消正在执行的命令。缓存有 ready 语义，成功的空列表也是已就绪；Get/Snapshot 和 emit 都返回副本，避免调用方修改缓存。

前端首个 agent 快照只建立基线。`working/queued -> done/消失` 和 interactive `busy -> idle` 产生一次完成提示；interactive 非忙消失产生会话结束提示。重新忙碌会清除结束闩锁。当前会话不标未读，后台会话标未读；手动关闭的真实 ID 由 `closedTokens` 抑制陈旧事件。

### State 事务

使用 `Store.SetAlias`、`SetHidden`、`SaveOpen`、`SetShell`，不要在 App 中写成 Load→修改→Save 两段事务。不存在的文件返回安全默认且无错误；损坏 JSON 或真实 I/O 错误同时返回安全默认和诊断错误。App 记录诊断后继续使用安全默认；用户触发的保存错误向 Wails 返回。

JSON 格式必须保持：

```json
// favorites.json
{"ids": [], "aliases": {}, "hidden": []}
// open-sessions.json
{"ids": []}
// settings.json
{"shell": "cmd"}
// projects.json
{"dirs": ["C:\\work\\project"], "favorites": ["C:\\work\\project"]}
// preferences.json
{"ui-theme": "dark", "term-theme": "nord", "term-font-size": "18", "terminal-layout-mode": "grid-2x2"}
```

项目配置中的每个元素就是用户选择并保存的工作目录字符串，不是独立的运行时对象；`favorites` 可省略，空白目录项会被忽略。默认文件目录固定为 `%LOCALAPPDATA%\ClaudeSessionManager`，不随 exe 文件名、路径或版本变化；测试通过 TempDir/注入目录隔离用户数据。旧 exe 目录 JSON、旧 `config.json/runtime.json` 和旧 WebView 设置均不自动导入，也不删除或覆盖。

界面主题、终端配色/字号、布局/分屏比例以及每日更新检查日期通过 `LoadPreferences` / `SetPreference` 读写 `preferences.json`。前端共享内存缓存按键串行保存；启动先加载设置，再初始化布局、主题和会话恢复。读取失败时不会把默认值回写损坏的配置；保存失败显示状态提示，重复设置同一值可重试。Wails 显式使用固定 `WebView2` 子目录，调试日志为同一数据目录下的 `agents-debug.log`。同时运行多个实例时，配置按键更新；打开会话清单仍为最近一次保存的快照。

项目存储和 App 边界必须保持以下语义：缺失 `projects.json` 返回安全空列表，损坏文件返回安全空列表并保留错误；添加、删除和收藏修改在跨进程锁内完成，使用规范化目录 identity，重复目录幂等成功；删除不存在的目录也幂等成功。App 的 `ListProjects`、`ChooseProjectDir`、`AddProject`、`OpenFolder`、`ListProjectFavorites`、`SetProjectFavorite`、`DeleteProject` 分别负责读取、打开原生目录选择器、校验并保存目录、校验目录并启动 Windows 文件资源管理器、读取/更新收藏、移除配置。收藏使用目录规范化值持久化，新收藏置顶，取消收藏幂等；选择取消不保存；打开文件夹只接受存在的目录；删除只移除配置、不删除真实目录、历史会话或终端，并清理对应收藏。

前端启动时先加载手动导入的项目目录和收藏，导航历史仅匹配 `projects.json` 中规范化后的完整目录 identity，不以路径前缀匹配，不自动包含子目录。未导入且未打开的历史目录不生成分组；归档列表/数量/搜索和项目用量预取同样限制在导入范围。真实 live terminal、当前待恢复 ID 和有效 native/pending 会话保留必要入口，但不放出同目录其他历史、不调用 AddProject；关闭最后一个入口后该外部组消失。原始 lastLoaded/provider cache、身份配对和启动恢复结果保持完整。没有历史的已导入目录仍以空分组可见，已保存但后来不存在的目录也保持可见。目录标题默认只显示末级目录名；同名（不区分大小写）时追加最短的可区分父路径，逐级延长直至能区分盘符或 UNC 服务器。标题与新建按钮的无障碍标签共用该显示名，悬停使用已保存目录的完整路径；分组 identity 和新建会话目标始终使用完整目录路径。顶部只显示「项目」和加号，无导入时提供「导入文件夹」引导，历史 loading/error 不禁用导入。选择成功后空目录分组立即出现并展开，收藏目录分组排在普通目录之前且保持收藏顺序，文件夹图标使用高亮色。已导入项目和仅有打开会话的外部目录右键都提供添加/取消收藏和打开文件夹；目录分组的 `+` 直接复用 `StartNew(dir)`，打开文件夹失败时显示状态提示。应用重启后目录和收藏从 `projects.json` 恢复，而会话恢复使用会话记录自身的 `dir`，不从项目目录列表推导。已导入目录右键提供「移除项目」，session controller 通过 bootstrap 接入已有 `DeleteProject`，成功后按规范化 identity 从内存导入列表和收藏中移除，同步导航、归档数量和项目用量预取；不关闭终端。尚有 live 会话时保留必要外部入口，不再显示移除菜单；最后一个会话关闭后分组消失。保存失败保留原列表，停止后的迟到响应不更新新生命周期。

### Update 状态机

前端更新 controller 的模式是 `idle -> checking -> ready -> applying -> idle`。检查失败、下载失败、应用失败都解除 busy/disabled 并允许重试；ready 信息跨菜单关闭/重开保留。进度经过 clamp，`重启中` 显示 toast。更新以终端 Manager 写入完整的恢复清单为提交点，成功后才关闭 ConPTY 和共享服务。Codex 身份观察在 Manager 生命周期锁内暂缓，写入失败即继续处理原生回复，写入成功则先释放身份锁再回收终端。失败的临时清单不会进入普通重试，更新后重复关闭也不会覆盖已经保存的清单。

更新源只认 `v*-wails` 正式 Release；`.old`、`.update-*.old` 和 `.new` 是 Windows 自替换的临时残留，启动时尝试清理。旧程序备份带随机后缀，避免上次备份因旧进程尚未退出而阻止下一次更新。更新核对 Release 资产 SHA256、实际下载大小和 MZ 头，但不做代码签名验证；exe 目录需要可写。更新前保存打开会话失败时不会关闭终端或替换程序。

## 应用名称与图标

应用显示名称为 TheOne，`main.go` 的窗口标题、前端 HTML title 和 `wails.json` 的 name 保持一致。正式下载和构建产物使用 `TheOne.exe`；Release 额外保留同内容的 `claude-terminal.exe`，供旧版更新器使用。数据目录仍为 `%LOCALAPPDATA%\ClaudeSessionManager`，固定窗口类名仍为 `ClaudeSessionManagerWindow`，以兼容既有更新、设置和任务栏角标。

`assets/icon.svg` 是 TO 合字的矢量母版：靛蓝圆角底、暖白 O 轮廓和留白 T。`assets/build-icon.cjs` 使用设计环境中的 Playwright 与 Microsoft Edge，将母版导出为透明 PNG 和包含 16、20、24、32、40、48、64、128、256px 的 ICO。Playwright 仅用于设计导出，不加入应用运行依赖或普通构建；可通过设计环境的 `NODE_PATH` 提供。

修改母版后，在仓库根目录执行：

```powershell
node assets/build-icon.cjs
windres --input=assets/icon.rc --output-format=coff --output=.codex-build/theone-icon-resource.syso
# 确认前两步成功后再替换已跟踪的链接资源。
Copy-Item -LiteralPath .codex-build/theone-icon-resource.syso -Destination rsrc_windows_amd64.syso
```

`assets/icon.rc` 使用图标组 ID 3；Wails Windows 窗口和资源管理器都使用这份 exe 图标资源。常规 Go/CI 构建直接链接仓库中的 `rsrc_windows_amd64.syso`。构建后执行 `./assets/verify-icon.ps1 -Path .codex-build/TheOne-dev.exe`，验证所有原生图标帧与 ICO 完全一致，并检查 Windows 提取图标的颜色；可添加 `-PreviewPath .codex-build/theone-exe-icon.png` 保存提取预览。

## 构建、测试与环境

前置条件：Windows 10/11、WebView2 Runtime、Go 1.25、Node 22/npm，以及需要运行真实集成测试时在 PATH 中的 Claude CLI。普通 Go/Node 测试不依赖真实 Claude 或 ConPTY。

```powershell
cd frontend
npm ci
npm test
npm run build
cd ..
go test ./...
go vet ./...
New-Item -ItemType Directory -Force .codex-build | Out-Null
go build -tags "webview2 production" `
  -ldflags "-s -w -H windowsgui -X github.com/gp-alex-chen/claude-session-manager/internal/app.Version=dev" `
  -o .codex-build/TheOne-dev.exe .
```

应用调试日志通过构建标签隔离：默认及 CI 发布构建不添加 `debuglog`，`agent.DebugLog` 直接返回，不创建日志目录、不写入或截断已有 `agents-debug.log`；前端 Wails `DebugLog` 入口同样经过该开关。本地诊断时显式使用 `-tags "webview2 production debuglog"` 构建。CI 分别验证发布构建不写日志与诊断构建可写日志，测试使用临时目录隔离用户数据。`log.Fatal` 仍报告启动失败，不写应用日志文件。

真实环境测试使用明确的 integration tag：

```powershell
go test -tags integration ./internal/terminal  # Windows ConPTY
go test -tags integration ./internal/agent     # claude agents --json
```

Codex 的真实 Windows 检查独立执行，普通单测仅使用 fake 传输和临时目录：

```powershell
go test -tags integration ./internal/provider/... -run 'TestCodex' -v
```

这些测试在隔离 CODEX_HOME 中检查历史/恢复 RPC、ConPTY 启动、原生 remote TUI 新建/resume、身份与清理。实时用量测试使用 loopback Responses SSE 假模型，让真实 Codex 执行唯一合成提示，验证 completed、TUI 回复和 input/cache/output/reasoning 快照贯通；主请求恰好一次，已识别的独立标题 schema 请求由假服务返回合法 JSON，不能混入主线程统计。不使用真实凭据或会话，不调用外部模型。合成历史/模型夹具记录实际安装的 Codex CLI 版本，不再根据固定版本白名单跳过集成测试；仅 CLI 无法定位时明确 skip，实际协议、夹具或断言不兼容应报告失败。需要恢复并发送模拟模型请求的合成历史使用相同的本地 fake model provider，不在 resume 时更换原会话 provider；TUI 用显式 bracketed paste 注入提示，等可见回显再提交，不依赖粘贴节奏推断。普通 ConPTY 启动测试独立运行。CLI `0.175.0` 已通过全部隔离集成用例。这些检查不能代替真实模型任务、真实审批交互或 GUI 人工验收。

普通测试重点覆盖：state TempDir/事务、terminal fake PTY 与锁边界、agent fake Fetcher 取消、App 命令/存储编排、前端 Node 内置测试和 fake DOM。修改前端后必须先 `npm run build`，因为 `frontend/dist` 会被 Go embed。

项目目录相关的最小验证命令：

```powershell
cd frontend
node --test test/app-bootstrap.test.js test/backend-bindings.test.js test/projects-controller.test.js test/session-controller.test.js
node --check src/app/bootstrap.js
node --check src/sessions/controller.js
node --check src/sessions/view.js
cd ..
go test ./internal/state ./internal/app
git diff --check
```

这些测试覆盖项目和收藏保存/重启读取、收藏置顶、缺失或损坏配置、规范化重复目录、单行项目入口、空目录分组、选择取消与添加、目录分组加号、已导入项目及 live 外部目录的右键收藏、失效目录新建失败，以及 Wails wrapper 方法集合和参数转发。新增手动导入测试覆盖默认不显示其他历史、目录精确匹配、归档与预取范围、runtime 所有权、历史等待/失败时导入、导入后展开、旧项目读取跨 stop/restart 失效，以及 fresh renderer 读取已保存导入清单并恢复原有外部会话。Go/App 测试另外覆盖兼容性 `DeleteProject` 只移除配置、不触碰真实目录和已有会话的边界；前端验证右键移除的持久化、收藏清理、归档范围、重新导入、live 终端保留、保存失败及 stop/restart 迟到响应隔离。

## 扩展流程

1. 在 `internal/app` 增加导出 Wails 方法或对应领域编排；纯逻辑优先放入 `internal/*` 并补 Go 单元测试。
2. 更新或用 Wails CLI 重新生成 `frontend/wailsjs` wrapper；生成后审查方法集和路径，不要提交无关 model 文件。
3. 在 `frontend/src/api/backend.js` 保持唯一绑定边界，并同步 Node binding test。
4. 把 UI 行为放入对应领域 controller，通过 bootstrap 注入依赖和事件；不要再把业务逻辑堆进 `main.js`。
5. 补 Node fake/controller 测试，必要时补 Windows integration test；运行 `npm test`、`npm run build`、`go test ./...`、`go vet ./...`。

## 发布与限制

CI 对 PR/main 只做 validate；`v*-wails` tag 或手动触发才运行 Windows 交叉构建。artifact 名称为 `TheOne-windows`，包含 `TheOne.exe`。tag 发布 GitHub Release 时额外复制同内容的 `claude-terminal.exe` 兼容资产，确保已经发布的旧版更新器仍能找到下载；新版本更新器查询 `TheOne.exe`。手动触发只保留 artifact。发布前把中文说明写入 `docs/releases/<tag>.md` 并随代码提交；CI 从该文件填充 Release 正文，文件缺失或为空时发布失败。正式版说明可用标题、无序列表、粗体、行内代码和 HTTPS 链接；应用会以安全的 DOM 节点展示这些格式，其他 Markdown 会作为普通文字显示。

ConPTY 会结束更新前的会话进程，但 open-sessions 清单会供新版恢复。Claude 的 `/theme auto` 可能因 conhost 背景查询误判亮色，需要在 Claude 内手动 `/theme light`。未读状态是内存态。pwsh 必须是 PowerShell 7 的 `pwsh`，不可用时回退 cmd；`pwsh` 宿主与 `cmd /c` 一致不加 `-NoExit`，透传子进程退出码退出，前端在异常退出时保留终端末屏并展示退出码及一键重开入口。

## Antigravity 终端与退出恢复

右键重命名复用 `RenameSession` 和 `favorites.json`。TheOne 显示名称按 `antigravity:<UUID>` 保存。新终端由后端核对状态行确认的身份后写入，身份切换有歧义时拒绝写入。历史读取把别名与最终显示名一并返回，侧栏和分屏优先显示别名。共享 ACP 继续用于原生历史查询。

AG 运行态通过共享 `internal/winwatch` 监听各自 runtime 目录下的 snapshot.json；正常空闲无周期读盘，快照被写锁占用时只重试待处理变更，监听失效才按 1 秒降级、重注册后停表。Windows overlapped watcher 固定 buffer/OVERLAPPED，取消后等待 GetOverlappedResult 回收再释放句柄；溢出、畸形记录与短文件名保守唤醒。关闭先取消并等监听退出、最后刷新后清理专属目录。Antigravity 的独立适配器、会话级状态回调、官方 ACP 只读历史、指定 ID 打开和 Windows 进程测试见 [Antigravity 接入](antigravity.md)。PTY 运行时保持 unbound，正常退出／更新前在全局启动锁外核对已确认的原生引用，再原子关闭并保存存活终端；待启动请求可取消，成功后的状态 worker 使用独立运行上下文。身份切换有歧义时撤销恢复资格，同时停止用量监听、清除该终端的用量。成功通知尚未开放。

AG 身份确认后，`usage_watch.go` 为该终端单独监听 `transcript.jsonl`。首次读取历史，后续按 300 ms 窗口合并通知。监听失败时每 5 秒尝试恢复，重注册后停止定时检查。`GetUsageSummary` 只查询已确认的会话和目录对应的内存快照。前端接收 `usage:changed`，在原生身份首次确认或撤销时重新核对可见窗格，避免用量事件早于状态事件时漏掉首次更新。用量不会授予会话恢复资格。

## Codex 安装路径与环境兼容

CLI 查找先尊重当前进程 PATH，缺失时检查绝对路径形式的 `CODEX_INSTALL_DIR` 和官方 `%LOCALAPPDATA%/Programs/OpenAI/Codex/bin/codex.exe`。Windows 安装器更新用户 PATH 后，已运行的 TheOne 可能仍保留旧快照；不全盘扫描、不修改全局环境。已解析程序目录只加入该 Codex 终端的 PATH，其余继承路径继续保留；App 不再用旧 PATH 重复否决已解析的程序。此修复不刷新全部环境变量，其他自定义变量变更仍需要从环境已更新的启动器重新启动 TheOne。

启动时先加载本地偏好、布局和主题，再解除工作区交互限制；会话历史和自动恢复继续异步执行，`start()` 的 promise 仍覆盖完整恢复便于生命周期协调。在用户尚未主动选择焦点时，第一个恢复的可见窗格立即聚焦。Registry 并发读取各来源后按注册顺序聚合；前端在同一个 request/run 内按来源渐进提交，筛选变化只淘汰显示，不能丢弃本轮恢复的局部结果。有待恢复的 Antigravity 会话时使用 `StartupHistory` 私有快照和三段式恢复绑定，每轮一次 fresh 目录读取，凭据按 generation、已保存 ID、CLI、目录及短 TTL 限定；普通手动打开和退出确认仍使用原有 fresh 核对。新增绑定必须同步 Go、`frontend/wailsjs/go/app/App.js`、`src/api/backend.js` 与 binding 测试。

渐进恢复使用 lifecycle 内固定的原始 saved-ref 集合，而非后续实时 open-sessions 文件作为授权；用户关闭和成功 PTY 注册分别撤销原引用的恢复资格及退出 carry。尚未成功启动、未明确关闭的旧引用在最终原子退出快照中保留，generation 不匹配不携带；已启动但身份未确认或退出核对失败的 agy 不得通过 carry 复活。

Antigravity 元数据通过 `sharedAntigravityACP` 复用应用级 stdio 进程，query gate 保护 initialize 与完整分页，epoch/state mutex 保护所有权，状态锁内不做 Open/Close/Wait。所有已取得连接的摘除路径登记 retiring completion，CloseService 不取 query gate 但等待已登记回收；BeginService 保持 lazy。请求取消通过实例限定的 Abort 解阻同步管道写入，撤销 AfterFunc 后才释放 query gate；connection context 独立于 UI/request。仅 metadata RPC reader 丢弃无 ID 通知并持续读取，通用 Codex reader 的通知流不变。cache epoch 隔离服务关闭/重开，fresh 仍实际请求列表；服务不创建、加载或提示原生会话。
