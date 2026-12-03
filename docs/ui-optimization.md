# TheOne UI 优化报告

创建日期：2026-12-02；最后更新：2026-12-03。实现基线：`main` / `b5d510482d8b4820d163b80ef66604a4a2768218`。

## 目标与边界

本轮保留 Go、Wails、WebView2、xterm.js 与现有 Agent 接入。沿用左侧项目树、右侧终端工作区；新建会话继续使用项目行的 `+`，选择 Agent 后直接启动。不新增项目聚焦布局、右侧创建表单或其他设计方向。

上一轮只落实了部分信息标签和状态提示，未还原已确认的「项目树工作台」整体视觉，属于执行偏差。本次以该稿件为基准修正实际产品布局，并用同组六个会话和演示目录进行对照，不新增设计方案。

重点是还原布局、间距、表面颜色与控件层级，同时让用户更容易识别当前会话、需要处理的状态，以及数字的统计范围。终端 host、会话身份、分屏交换、原生审批、保存恢复和更新规则保持现有业务语义。

## 现状与已实施调整

| 区域 | 当前问题 | 本轮处理 |
| --- | --- | --- |
| 应用框架 | 独立品牌栏重复系统标题栏，占用垂直空间 | 根据实机反馈移除整条 55px 品牌栏；明暗开关移至现有工具栏布局按钮右侧；UI 切换不改变已保存终端主题 |
| 项目移除 | 已导入目录缺少移除入口 | 目录右键「移除项目」接入现有 DeleteProject，只移除配置与收藏；磁盘文件和历史保留，live 会话继续可用，关闭后外部分组消失；可重新导入 |
| 项目导入 | 所有原生历史目录自动生成为项目，侧栏过杂 | 复用文件夹选择与 projects.json，仅手动导入的完整目录进入历史导航、归档和项目用量预取；实际打开/待恢复会话保留必要入口，不自动导入其目录 |
| 侧栏结构 | 来源筛选在搜索上方，归档在顶部 | 搜索在上、来源筛选在下；默认 242px 并尊重已有宽度；底部额度上、设置左、归档右 |
| 表面与边界 | 暖色大块选中及贴边方形窗格与稿件不符 | 中性浅/深色表面、陶土细条选中、终端外侧 14px 留白、8px 圆角卡片；原 8px 拖动轨道保留 |
| 订阅额度 | 环图占底栏右侧 | 默认摘要使用独立周期剩余条形；Antigravity 第三方分组仅在详情显示，不占底栏；多层环图、均匀使用刻度和账户/重置卡入口保留在详情中 |
| 会话行 | 单行标题容易截断，运行状态主要依赖图标，来源和状态需要悬停确认 | 标题最多两行；显示 Agent、当前状态与独立未读提示；长标题和原时间保留完整提示 |
| 项目分组 | Token 数字没有直接说明范围；搜索后无法直接判断已打开数量 | 显示已打开数／已知会话数，保留项目累计 Token 的悬停说明；折叠时保留待处理与未读提示 |
| 窗格标题 | Agent 和项目位于会话名称之前，窄窗格难以辨认任务 | 两行显示会话名称与来源/项目，保留原 select、拖动和交换行为及完整路径提示；透明 select 仅覆盖标题区域，键盘焦点可见 |
| 会话用量 | 紧凑数字没有可见的累计范围标签 | 标注会话累计，保留暂无数据、待统计、加载、失败和旧数据的区别 |
| 空列表 | 首次使用、加载、筛选无结果、读取失败容易混淆 | 使用对应状态的简短指引；历史失败局部显示并提供普通刷新重试 |
| 工作区 | 路径、汇总与关键操作的主次层级可改善 | 工具栏由约 70px 压至 40px，项目与路径单行显示、长文本省略并保留完整提示，右侧操作常驻；状态栏及侧栏调整能力保留 |

## 状态和统计口径

- 当前运行状态复用 `classifyAgent()`；未知状态明确显示未知，失败和中断不当作完成。
- `unreadSessions` 也包含普通会话结束，因此统一称为“未读动态”。它作为附加信息，不覆盖执行中、等待回答或待审批等当前状态。
- 项目会话统计来自搜索和“已打开”筛选之前的导航快照，包含当前来源范围及仍需保留入口的已打开会话；不包含归档，不代表所有未加载来源的完整历史。
- 统计使用现有 runtime token／原生会话 ID 映射，旧历史条目不计为当前终端的所有者。
- 历史部分失败时保留成功结果和已有缓存，并标明历史不完整；不能把查询失败解释为零条。
- 会话累计 Token 与账户订阅额度分别统计；缺失数据不显示为零。

## 验证与验收

先增加确定性检查，再实施对应改动。逐步检查状态转换、身份映射、筛选前计数、折叠提示、pane select 与终端 host 保持、历史失败和重试隔离。运行相关前端测试、`npm test` 和 `npm run build`；使用演示数据检查明暗主题、220–360px 侧栏、长标题、窄窗格、多会话与空白／失败场景。

上述调整已进入实际前端代码。浏览器验证使用生产 bootstrap、session、agent、pane、usage 控制器以及真实 xterm.js，后端全部为隔离演示数据。它验证产品组件，而非此前独立设计稿。

| 验证 | 实际结果 |
| --- | --- |
| `cd frontend; npm test` | 438 项通过，0 失败 |
| `cd frontend; npm run build` | 退出 0；前端 JS/CSS 和嵌入 helper 构建成功；生成文件未加入变更 |
| `node .codex-build/ui-qa/check.cjs` | 退出 0；10 组检查通过；实际 DOM 状态、未读、折叠、焦点、搜索计数、原新建菜单及窗格交换检查通过 |
| 明暗主题及尺寸 | 800／1180px 窗口，220／280／360px 侧栏；长标题与临时会话说明无元信息裁切、无横向溢出 |
| 原稿对照 | 同一组六个会话及目录；按用户最新反馈移除原稿的 55px 品牌栏；工作区和侧栏从内容区顶部填满窗口，按实机反馈将工具栏压缩为 40px 单行，项目名与路径并排；终端 padding 14px、radius 8px、浅色 panel/surface 色值一致；已查看稳定的明暗截图 |
| 原生选择器 | 真实 ArrowDown 键盘输入成功切换；鼠标/change 路径及 host 保持通过 |
| 额度弹层 | 800×600 窗口、12 个 Antigravity 分组/周期展开，顶部不越出侧栏内容区且底部在视口内；内容、窗口和 footer 尺寸改变会更新可用高度 |
| 手动导入 | 演示数据含 30 条历史，默认 0 个工程分组；点击原导入入口后先显示 1 个目录/10 条历史，再导入第 2 个目录后显示 20 条；取消保持原列表，归档计数随导入更新，不启动终端 |
| 项目移除 | 右键菜单、移除后归档范围、重新导入、失败保留和 fresh renderer 读取通过；浏览器验证 terminal/host/xterm 为同一实例，关闭最后一个外部会话后分组消失 |
| 导入与恢复 | 精确匹配规范化目录，不自动包含近似路径或子目录；历史等待/失败时仍可导入，空目录立即可见；旧 startup 的项目读取失效；fresh renderer 保留导入列表和原保存外部会话 |
| Go 项目与存储 | `go test ./internal/app ./internal/state` 退出 0；包含项目保存、重启读取、目录选择取消、规范化去重、移除仅改配置且磁盘目录保留等现有测试 |
| 终端身份 | 交换窗格后保留同一 terminal 对象、host 和 xterm 实例；历史重试不重建终端 |
| 空白及历史失败 | 无会话时显示指引；局部失败保留成功结果和已有入口；恢复成功后清除本地提示；迟到失败不重新打开提示 |
| `git diff --check` | 退出 0；未出现整文件换行差异 |

复审中修正了两个问题：普通会话结束的未读 tooltip 不再称为“已完成”；折叠行及其关闭按钮退出键盘焦点序列，展开后还原。本次布局修正还覆盖了新增留白后的 divider 内容尺寸计算，以及高底栏上方额度详情的可用高度。Sol 对最终视觉边界、弹层修正以及手动导入范围与生命周期隔离复核通过；主代理独立检查全部 diff 并完成上述测试与画面检查。

## Windows 预览构建

生产构建使用 Go 1.25.0、`GOOS=windows`、`GOARCH=amd64`、`CGO_ENABLED=0`，输出到忽略目录：

```powershell
# GOCACHE 和 GOTMPDIR 指向项目内 .codex-build 的专用缓存目录。
go build -buildvcs=false -tags "webview2 production" `
  -ldflags "-s -w -H windowsgui -X github.com/gp-alex-chen/claude-session-manager/internal/app.Version=ui-preview-b5d5104" `
  -o .codex-build/TheOne-ui-preview.exe .
```

退出结果为 0，产物为 14,984,192 字节，PE 文件头为 `MZ`，版本注入为 `ui-preview-b5d5104`。

SHA256：`6428B8D8522CE19FB089A5B69975BE6601F8D835349CD21FA7B2542B6587EB58`。

未运行真实 Wails 桌面 GUI、真实 Claude／Codex／Antigravity 或真实 ConPTY，也未验证发布升级。Go 源码、Provider 协议及恢复流程未修改；本次另跑 `go test ./internal/app ./internal/state` 通过。浏览器使用演示数据，不读取用户会话或个人状态。

## 主要文件

| 文件 | 变更 |
| --- | --- |
| `frontend/src/sessions/presentation.js` | 无副作用的状态文案、未读标志与导航统计 |
| `frontend/src/sessions/view.js` | 行内元信息、项目摘要、键盘与折叠焦点呈现 |
| `frontend/src/sessions/controller.js` | 手动导入及右键移除、DeleteProject 接线、live/待恢复会话例外、归档与预取过滤、导入与旧读取生命周期、筛选前快照、历史重试和空列表指引 |
| `frontend/src/agents/controller.js` | 修正普通结束后的未读 tooltip／aria 文案 |
| `frontend/src/panes/view.js`、`frontend/src/panes/controller.js` | 两行会话标题、原生 select、空窗格提示及底部实际状态条；退出时旧审批快照不保留 CLI 操作提示；divider 扣除外侧 padding |
| `frontend/src/quota/view.js`、`frontend/src/styles/quota.css` | 剩余额度条形、详情环图及可用高度约束 |
| `frontend/src/settings/controller.js` | 工具栏明暗主题切换及监听生命周期 |
| `frontend/src/usage/view.js` | 持续渲染会话累计标签 |
| `frontend/src/workspace/controller.js`、`frontend/src/app/bootstrap.js` | 工作区汇总和状态变化后的展示同步 |
| `frontend/src/index.html`、`frontend/src/styles/base.css`、`frontend/src/styles/themes.css`、`frontend/src/styles/sidebar.css`、`frontend/src/styles/terminal.css` | 移除独立品牌栏、侧栏顺序、中性配色、工具栏和终端卡片框架 |
| `frontend/test/` | 状态、筛选前统计、未读口径、历史重试／迟到结果和已有界面契约测试 |
| `README.md`、`docs/maintenance.md` | 对齐实际交互和维护说明 |

本报告的实现基线为 `b5d5104`，UI、测试和文档随源码提交。正式版功能说明见 [v1.6.0 更新说明](releases/v1.6.0-wails.md)。预览 EXE、截图及缓存位于被忽略的 `.codex-build/`，不纳入提交。

## 后续范围

2026-12-03 追加了用户确认的「会话审核第一版」，见 [功能和验证说明](session-review.md)。它包含右键审核、空要求输入框、下方可维护的常用要求、Agent/模型/思考等级，以及有缩进的独立子会话。本节以前的 UI 改造记录、旧构建 hash 和未改 Go 的说明仅描述当时 UI 阶段；追加功能已改动 Provider 启动、身份持久化和恢复边界，以新功能说明及最终构建验收为准。未增加额外设计稿。

Rust／原生 GUI 迁移、替换终端内核和重新渲染 CLI 表格均不属于本轮。此前 UI 阶段未改动 Provider 与持久化；后续审核功能的相关改动已在上文说明。发布继续使用现有 Git tag、CI 和自动更新机制。

## 对照记录与实现边界

实装截图：`../.codex-build/ui-qa/approved-fixture-light.png`、`../.codex-build/ui-qa/approved-fixture-dark.png`；原稿验证截图：`../.codex-build/ui-qa/approved-reference.png`；尺寸/颜色记录：`../.codex-build/ui-qa/design-comparison.json`。这些是忽略目录中的本地 QA 产物，不作为新设计稿，也不纳入提交。

终端内的 CLI 输出、字体和 ANSI 配色遵循用户保存设置。演示实装保留 Claude 暖黑终端；确认稿中的纸白终端和静态示例输出不强制覆盖现有配置。界面项目名依真实目录推导，不新增稿件中的演示项目别名。多周期额度逐项保留，因此实际摘要可比稿件单周期样例更高。分隔线继续用可拖动的独立 8px 轨道，未换成静态 10px gap。Windows 原生窗口装饰保持现有行为。
