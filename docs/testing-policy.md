# 测试资产治理与分级验收规范

本规范适用于后续日常开发。已有专项方案若明确要求更严格的验收，仍按该方案执行。测试的目标是发现真实回归，不以测试数量、全绿或覆盖率数字作为独立目标。

## 1. 保留、合并和退休

- **保留有效契约。** 已修复的身份、恢复、持久化、并发、取消、审批隔离、投递去重等回归，即使长期通过也不能只因“老”或“慢”删除。旧状态格式、已发布 Wails 方法与实际仍受支持的兼容行为也属于产品契约。
- **同层重复才合并。** 对同一实现、同一输入风险、同一失败判据的重复断言，由真实负责模块保留；参数化或表驱动不等于减少输入场景。上层保留能够发现接线、先后顺序和跨模块错误的集成测试，不能用只验证 helper 的单测替代。
- **退休已失效约束。** 已完成迁移的旧类名/占位符禁止串、仅描述某次 UI 审批稿的像素/颜色/时长、正式删除功能的行为测试可以退休。仍有效的可达性、键盘焦点、主题变量、布局几何与交互行为继续验证。若设计值确实属于现行产品要求，应保留该断言。
- **测试通过真实入口。** 模块内部细节测试直接调用 owning module；组合层使用实际 UI 事件、history/backend 入口或生命周期回调。使用 fake、虚拟时钟、可控 deferred 和临时目录，不为了旧 mock 增加生产 debug/强制执行接口。
- **失败必须可见。** 修复先复现失败，再修改最小原因。测试夹具与真实协议不兼容时，记录原始失败并判断是产品缺陷还是夹具过时；不得通过删断言、宽松期望或 CLI 版本白名单消除失败。缺少 CLI、交互式 Windows Shell 或专用隔离 fixture 等明确运行条件时才允许说明原因后 skip。

每次删除或合并先记录 `原断言 → 保护的风险/输入 → 接替测试及失败判据`。若行为已退出支持范围，说明退休依据。证据不足时保留原测试，不以机械减少数量为验收目标。

## 2. 默认验证频率

| 场景 | 验收要求 |
| --- | --- |
| 局部编码、调试 | 修改模块的确定性单测与对应回归；先运行红测，再运行修复后的绿测。 |
| 完成一个语义任务、准备提交 | `go test ./...` 和 `cd frontend; npm test`；修改 Go 时 `gofmt -l`、相关 `go vet`，始终检查 `git diff --check`。普通单测成本低，优先保持全量。 |
| 并发、生命周期、PTY、持久化、身份/投递边界 | 相关包或全量 `go test -race ./...`，保留顺序、取消和写盘失败回归；影响全局锁序或恢复时运行完整 race 矩阵。 |
| 前端组合层、Wails 绑定或打包路径 | 对应模块 + bootstrap/绑定合约 + 全量前端；`npm run build`，检查 helper/notice 生成物及 Go 绑定一致性。 |
| Provider RPC、真实 CLI 参数、ConPTY 集成或其夹具变化 | 对应 `-tags integration` 测试，实际使用当前可用 CLI；普通单测与集成结果分别记录。只修改普通断言、文档或无协议变化的 UI，不要求反复重跑约百秒的原生套件。 |
| 阶段里程碑、发布前 | 全量普通单测、全量 race、`go vet ./...`、`go vet -tags "webview2 production" ./...`、前端打包、相关真实集成和 Windows 生产构建；验证 PE `MZ`、非零大小、架构、版本 ldflags 及 SHA256。发布 CI 的既有门槛不降低。 |

常用定向命令（PowerShell）：

```powershell
cd frontend
node --test test/session-pairing.test.js test/session-view.test.js test/session-modules.test.js
node --test test/session-history-restore.test.js test/session-controller.test.js test/app-bootstrap.test.js
node --test test/backend-bindings.test.js
npm test
cd ..
go test ./internal/app -run TestFrontendBindingMethodsRemainPresent -count=1
go test ./internal/provider ./internal/provider/codex -run 'TestBoundedBuffer|TestReviewModelCatalog' -count=1
go test -tags integration ./internal/provider/codex -run 'Integration$' -v -count=1 -timeout 12m
```

普通测试禁止读真实用户历史、凭据或启动外部模型。真实 CLI 集成使用独立临时 `CODEX_HOME`/专用隔离 fixture 和本地模拟模型；不能用真实账号代替 fixture。报告明确区分单测失败、测试环境缺项、真实 CLI 协议失败与 GUI 人工验收未执行。`-count=1` 用于需要确认实际重新执行的定向回归或里程碑，而非每次编辑强制重新编译全项目。

## 3. 2026-12 本轮治理记录

基线 `main/f619205` 加上当时已存在的未提交 Codex 版本门槛修复。前端测试 604 条，普通 Go 顶层 `Test` 518 个（另有 32 个标记 integration 的顶层 `Test`；包含测试夹具入口，未计子用例）。治理后为前端 577 条、普通 Go 517 个、integration 32 个，`session-controller.test.js` 从 132 条收敛为 104 条。数量变化主要来自同层合并与过时约束退休；23 条 pairing/view 测试原样迁移，不属于删除覆盖。

| 原测试/断言 | 处理与接替的失败判据 |
| --- | --- |
| `css-architecture.test.js` 中旧 `--panel-radius`、obsolete settings selector 禁止串；`workspace-design.test.js` 中已移除的 header/brand 文案；`projects-controller.test.js` 中旧项目列表选择器 | 已完成迁移的临时禁止串退休。CSS 入口顺序、所有文件唯一导入、主题 token 唯一且一致、引用有声明/动态 ownership 的检查保留。 |
| footer 顺序在 workspace/CSS 重复；固定 quota 偏移、workspace 40px/14px、对话框 680px/500px、旧背景和项目标题样式 | 合并 footer 唯一挂载及顺序；保留 popover 朝向、窗口可达性、控件唯一、收藏区分、隐藏行不可点击。具体像素和视觉稿值不再是行为断言。 |
| settings 固定动画时长与 update card 样式、token usage 旧布局细节 | app 动画开关、设置面板显隐/焦点、窄窗适配和 update progress track 保留；用量只驻留 pane，详情在有界浮层；现有 settings/update/usage/pane 行为测试验证具体运行时状态。 |
| pane 卡片颜色、固定 inset 与旧 marker；工作图标固定 6s | 保留支持布局与对应 grid-area、divider tracks/CSS 变量、终端挂载与滚动、focus overlay 不截断输入，以及持续工作状态动画；`pane-controller.test.js` 独立验证窗格分配、尺寸与头部身份结构。 |
| `backend-bindings.test.js` 15 条 wrapper/export 正则与 Go 手写方法列表 | `frontend/test/fixtures/wails-contract.json` 是独立明确的 72 个 UI 绑定/实参契约。Go 反射核对全集、参数数量和 JSON 类型兼容（Startup/Shutdown 是生命周期回调）；JS 实际执行 wrapper 与 esbuild 生成的 API，核对一对一调用、参数顺序/身份、结果原样返回。隔离副本交换 RestoreSession 参数可复现明确失败。 |
| controller 文件中 3 条 pairing 和 20 条纯 view 测试 | 原测试名、输入和断言不变，迁至 `session-pairing.test.js` / `session-view.test.js`；共用测试 DOM fixture，不新增生产接口。 |
| 项目反复刷新不重复绑定 | `session-modules.test.js` 重复绑定和加载仍只有一次监听；controller 的真实 chooser → AddProject → 空项目组接线测试保留监听与调用数断言。 |
| 直接 `pairNewSessions` 的 FIFO、标签、失败重试、退出取消 | owner identities 测试保留已有历史排除、FIFO、串行持久化、失败待确认及退出后不重试；controller 通过实际 history reload 验证配对/映射/标签/AdoptSession 顺序。stop 后重启的回归现在明确统计真实 adoption 次数；Codex 临时终端用已注册 provider 的实际历史响应验证不误配。 |
| controller `renderSessions`、`toggleProvider`、`refreshHidden`、`autoRefreshSessions` 测试入口 | 由 mock backend 的实际 history 读取、真实筛选和归档按钮、虚拟时钟的实际 reconciliation callback 接替。保留延迟回调、筛选世代、归档警告、关闭/恢复与预取相关断言；归档删除测试增加删除前目标确实已加载的前置断言。隔离副本去掉删除墓碑后，晚到历史/归档不能复活已删审核的测试明确失败。 |
| Codex `review_models_test.go` 对核心 bounded buffer 的直接 oversized Write/IOCopy | 在 `provider/bounded_writer_test.go` 统一验证首次超限写、1 MiB 多 chunk Copy、两种 Reader 路径和自定义错误/上限。Codex 模型目录的缺 data、循环分页及连接关闭独立测试保持。 |

`sessions/controller.js` 只收敛无外部生产消费者的 12 个返回项，`history.js` 移除仅供旧测试强制刷新的方法及筛选方法的额外返回；内部 history/projects/archive/identity 回调与真实 UI 行为不变。`startNew`、`closeRealSession`、`renameSession` 保留为有明确业务语义的命令测试边界，不为接口减数改写高风险安全回归。已发布 Wails 绑定、状态文件格式、用户数据迁移和 provider 协议不在本轮收缩范围内。
