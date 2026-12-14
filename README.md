# TheOne

一个程序，管理多个 Agent。TheOne 是 Windows 原生 Claude / Codex / Antigravity 会话管理器：Go/Wails v2、xterm.js 与 ConPTY 组成右侧多会话终端，左侧列表负责分组、折叠、恢复和归档；切换和关闭都在左侧会话列表完成。

![界面预览](docs/images/overview.svg)

> 图片采用应用默认的日间 UI 和「Claude 暖黑」终端主题；其中的项目名、路径和会话内容均为演示数据，不对应任何真实项目。

## 功能

- 多会话 ConPTY 终端：会话后台保持运行，切换互不关闭；支持恢复、新建、重命名、归档和关闭。
- 「设置 → 外观」提供「启用界面动画」开关，默认开启，切换立即生效并保存；关闭后，环形菜单、弹窗、状态图标与界面过渡静态显示。动画完全由应用内开关控制，不受系统减少动态效果设置影响。
- 项目分组的 `+` 展开环形 Agent 选择器，点击 Claude、Codex 或 Antigravity 图标即可新建对应会话，各来源可混合分屏。采用紧凑圆环和同步淡入的轻量动效，支持悬停名称、方向键选择、Esc 收起及窗口边缘避让；关闭「启用界面动画」后不播放展开动画。新建 Codex 会话在原生历史确认保存后自动绑定正式身份、更新标题并记忆打开状态，重启后使用原生 `resume` 恢复；尚未发送消息的空会话显示等待保存。
- 项目分组的 `+` 也可新建 Antigravity（`agy`）终端，与 Claude/Codex 混合分屏。通过官方状态行回调显示标题、执行中、待审批和错误；尚无回调时明确显示状态未知。通过官方 ACP 只读接口列出原生历史，点击指定会话后重新核对 ID 和目录，再用 `--conversation` 打开；正常退出／更新时保存已确认的原生会话，下次启动自动打开，也可从历史手动重新打开。 原生历史查询共用一个随 TheOne 生命周期管理的 ACP 后台进程，后续查询复用已初始化的连接。额度来源支持选择 Antigravity，并按原生回调的额度分组显示剩余百分比；终端内运行 `/usage` 后可读取新额度。右键「重命名」可保存 TheOne 中的会话名称。终端内的 `/resume` 和 `/rename` 分别用于切换会话和修改 CLI 原生标题。原生身份确认后，窗格标题栏显示会话累计 Token，点击可查看请求数、缓存命中率和最近请求明细。统计包含工具调用和上下文压缩，不合并独立子会话。完成通知暂未开放。安装与能力边界见 [Antigravity 接入](docs/antigravity.md)。
- 侧栏搜索下方 Claude / Codex / Antigravity 筛选按钮可以独立筛选历史，默认同时显示，至少保留一种来源；选择保存在固定 AppData 的 `preferences.json`。已打开的会话仍保留入口，关闭后遵循筛选；归档列表和计数跟随筛选。只使用某一种 agent 时，未选中且无打开/待恢复会话的来源不读取历史。 启动时界面先可用，各来源历史并行读取并陆续显示、恢复；自动恢复只填空闲窗格，保留用户的当前焦点。
- 会话左侧的产品图标同时显示状态：未打开为灰色，已打开及执行中保留 Agent 主色（Claude 暖陶土色、Codex 与 Antigravity 蓝色）。执行中图标不旋转，使用浅品牌色背景及文字前的状态点；状态点每 4 秒轻微呼吸一次，其余时间静止。等待、失败、中断、完成和未读继续使用原有状态标记；关闭界面动画时，仍保留静态的工作状态提示。
- Windows 任务栏在任一 Claude/Codex 会话等待权限批准或用户输入时，优先显示红色叹号角标；等待解除或会话关闭后恢复「已完成、尚未查看」的数量角标，没有未查看完成会话时隐藏。完成数量按会话身份去重，查看或主动关闭后减少；窗口失焦或最小化时完成仍会计入，失败、中断、等待审批及普通会话关闭不算任务完成；数字 1–9，更多显示 9+。角标随本次应用运行记录，重启清零。
- 本应用打开的 Codex 终端支持实时任务状态和会话 Token 用量。状态区分执行中、等待审批/输入、失败、中断与断线；只有官方成功完成事件触发完成提示。用量展示会话累计和最近请求的输入、缓存读取/写入、输出与思考 Token。
- 侧栏底部在设置和归档上方显示订阅额度剩余条形，各周期分别展示，默认跟随当前活动会话和分屏窗格焦点；点击额度摘要可选择「自动跟随会话」「Codex / ChatGPT」「Claude」或「Antigravity」，选择后自动保存，重启后恢复。固定来源时切换会话不改变额度来源，没有打开会话也可查看。详情中保留圆环：蓝色为 5 小时已用额度、橙色为周已用额度，灰色表示未使用额度，数字显示剩余百分比；只有一个额度窗口时使用单环。彩色弧线从 12 点沿顺时针增长，表示已使用部分；每个环的参考刻度表示按周期时间均匀使用时彩色弧线应到的位置，悬停或点击可查看参考百分比。点击查看窗口名称、重置时间与刷新按钮。Claude/Codex 额度属于所选 CLI 当前登录账户，Antigravity 底部摘要隐藏第三方额度，详情中保留最近终端回调的全部分组和圈层；它们和会话 Token 累计独立；例如 Claude 通过转换程序使用 ChatGPT 时可固定显示 Codex，但需要本机 Codex 登录对应账户；无法读取时显示对应的状态说明，刷新失败可显示带标记的上次读数。
- Codex 订阅详情提供「查看重置卡」按钮，只有点击后才查询可用数量、类型和到期时间；打开详情、切换来源和定时刷新均不查询卡片明细，确认后使用指定卡片；仅返回数量时可让服务端选择下一张。结果未知时提供「核对上次使用结果」，沿用原请求，不自动重复消耗；使用后重新读取实际额度。需要当前 CLI 和账户提供对应接口及可核对的账户标识。
- 明确确认使用 API 方式后，暂停该 Agent 的自动额度查询，保留会话 Token 统计和手动刷新入口；切换到订阅登录后，点击「刷新额度」重新识别并恢复自动刷新。临时失败、未登录或无法确认登录方式不会被当成 API 模式停查。
- Claude/Codex 的额度自动刷新统一为每 15 分钟一次，失败后的自动重试同样按 15 分钟间隔；点击「刷新额度」可手动刷新，不受自动刷新间隔限制，保留 30 秒的接口最小查询间隔。
- 重命名同步到 Claude/Codex 原生会话：Claude 使用内嵌官方 SDK 的离线 `renameSession`（需要 Node.js 18+），Codex 使用 app-server `thread/name/set`。归档仍使用本应用的隐藏状态。审核会话另有 Agent 原生永久删除入口，普通会话的永久删除及原生归档/取消归档尚未接入。实现与依赖说明见 [原生重命名](docs/native-rename.md) 和 [审核会话删除](docs/session-review.md#原生删除审核会话)。
- 会话引用：从侧栏把已有 Codex 会话拖入新建的 Codex 终端，引用文字插入草稿；通过原生动态工具读取目标并按指令发送消息，不再接入 TheOne 会话 MCP。旧版会话可继续作为目标，原生工具只在新建时注册；操作与恢复限制见 [拖入会话引用](docs/session-references.md)。
- 会话按工作目录分组；折叠、全局眼睛筛选、完成徽标、未读提示和完成动画保持独立。
- 采用均衡布局：侧栏默认 242px，可拖动调整到 220–360px 或一键收起，宽度和收起状态保存在固定 AppData 设置中。会话名称最多两行，附 Agent、当前状态和独立未读提示；活跃会话弱化历史时间，临时会话保留身份说明。项目添加和新建入口常驻显示。
- 项目列表以用户手动导入的文件夹为范围，归档和项目用量预取也遵循该范围；左侧搜索同时匹配项目目录和会话名称，「已打开」按钮只显示存活终端。搜索结果自动展开，搜索与导航筛选不影响后台任务、窗格切换或重启恢复；归档通过独立面板搜索和恢复。
- CLI 优先的紧凑工作区：顶部工具栏合并原全局底部通知与会话汇总，项目、路径、通知、布局和主题控件单行排列；每个窗格将会话名称、来源/项目、运行状态、审批提示、累计 Token 和移出按钮收拢到单行标题栏，不再占用终端底部空间。单屏外边距 2px，分屏外边距 4px，终端内部仅保留少量必要留白，8px 分屏拖动轨道保留。窄窗格优先显示会话和状态及操作，省略次要文字时保留完整悬停提示；下拉选择已在其他窗格显示的会话时，两边交换位置，焦点留在操作窗格。当前焦点以细边框表示。移出窗格仍保持会话打开，真正关闭仍从左侧会话行操作。
- 左下角「⚙ 设置」管理日间/夜间 UI 主题、8 套终端主题和底层 Shell（cmd / pwsh）。
- 终端支持单屏、上下/左右双屏、三分屏和四分屏；分屏控制线可拖动调整比例，清空窗格时会按布局自动收缩。
- 设置中的「更新」只检查 GitHub Releases 的 `v*-wails` 正式版本；应用每天自动检查一次，也可手动查看更新说明、显示下载进度并自动替换重启。
- 应用数据统一保存到 `%LOCALAPPDATA%\ClaudeSessionManager`，不受 exe 文件名或所在目录影响。收藏、项目、Shell、打开会话和界面设置分别保存为 JSON；主题、配色、字号、布局和更新检查日期保存在 `preferences.json`，WebView 数据位于 `WebView2` 子目录。旧目录的数据不会自动导入或删除。

## 快速使用

1. 从 [Releases](https://github.com/gp-alex-chen/claude-session-manager/releases/latest) 下载最新的 `TheOne.exe`，并确保 Windows 已安装 WebView2 Runtime。
2. 确认要使用的 `claude` / `codex` CLI 已安装、登录并加入 `PATH`，然后双击运行 exe。只安装 Claude 也可使用，选择未安装的 Codex 时会显示启动失败。
3. 点击左侧「项目」旁的 `+` 或空列表的「导入文件夹」选择工作目录；点击目录分组的 `+`，选择 Claude 或 Codex，即可在该目录下新建终端。历史会话仅在手动导入的完整目录内显示，不自动导入其他目录或子项目；导入列表会保存并在重启后恢复。已打开或上次保存待恢复的外部会话保留操作入口，不会自动导入其目录。同名目录会在标题后追加最短的可区分父路径，必要时包含盘符或网络服务器名；悬停查看完整路径。
4. 点击右侧工作区工具栏的「布局」选择单屏、双屏、三分屏或四分屏；分屏后的控制线可以左右或上下拖动。工具栏左侧按钮可收起和展开侧栏。
5. 右键已导入的目录分组可选择「移除项目」，只移除导入记录和对应收藏，保留磁盘文件及原生历史。已打开的会话仍保留入口，关闭后该外部分组消失；再次导入可重新查看历史。右键菜单也可收藏项目或打开文件夹；左下角「⚙ 设置」可调整外观、终端主题、Shell 和更新选项。

## 界面说明

会话右键的「审核…」会打开独立审核面板：填写本次要求，在输入框下方保存、复用、编辑或删除常用要求，再选择 Claude、Codex 或 Antigravity，通过下拉菜单选择模型和思考等级。模型列表随 Agent 加载，思考等级随模型更新；选择默认模型或默认等级时沿用 CLI 配置。读取失败仍可使用默认模型，也可重试，无需输入模型 ID。审核会话显示在原会话下方并缩进；两者可独立关闭。常用要求初始为空，每次审核保存当时的要求副本。详细说明见 [会话审核第一版](docs/session-review.md)。

v1.7.0 支持交付说明、文件引用和审核报告快照。新审核将报告保存到工作目录 `.theone/reviews/<审核ID>/report.md`，旧审核继续读取原位置。右键审核行选择「审核结果与反馈…」，可展开只读报告预览；「待回传意见」默认留空，留空时 Codex / AG 直接读取原始报告并反馈核对结果，填写时另存报告引用和补充意见。发送面板自动填好原会话和路径，最终确认才发送，不自动重开终端。旧排队记录仍独立保留，同份意见待发或结果未知时须先取消或核对。报告版本及回传边界见 [审核交接闭环](docs/session-review.md#交付说明报告与反馈)。

审核关系使用双向连接线：工作时以发送方主色间歇正向流动（约 1.5 秒流动、3 秒静止），报告发布回执通过哈希校验并保存新版本后立即以审核方主色反向播放一次。Claude、Codex、Antigravity 共用该 [自动交付约定](docs/session-review.md#自动确认报告交付)，不安装完成 Hook，也不会自动回传报告。

在原会话右键「审核…」的「发起审核」面板可选择「复用已有会话」。选中当前原会话下的一个已有审核后，可以按首次审核的方式填写本轮要求和交付材料。Codex 与 Antigravity 通过发送确认交给选中的审核终端，Claude 提供可复制的复审材料。详见 [在已有审核会话继续复审](docs/session-review.md#在已有审核会话继续复审)。

右键审核行选择「删除会话（Agent 原生）…」，核对目标再确认；程序会自动关闭属于该审核的终端，等待关闭与清理完成后再执行原生删除，正在执行的任务也会结束。Claude 调用 SDK `deleteSession`，Codex 调用 `thread/delete`，原生历史确认不存在后才移除本地审核记录；被审核的父会话和常用要求保留。Antigravity 按本机 CLI 能力提供 `conversations clean --yes UUID`；旧版不支持时显示原生 `/resume` → F4 删除步骤和只读核验按钮。超时或本地清理失败保留待核验状态，重启只核验与收尾，不自动重发删除。

本轮调整和验证范围见 [UI 优化报告](docs/ui-optimization.md)。项目行的 `已打开/已知会话` 数量来自已导入目录内的当前来源历史及保留的已打开会话，不含归档，不随搜索或「已打开」筛选缩水；折叠项目仍保留待处理和未读提示。历史读取失败会在列表上方提供重试入口，并保留已有列表及终端。

### 项目和会话列表

- 「眼睛」按钮只影响已经折叠的目录：开启时保留其中正在运行的会话，关闭时折叠目录中的会话全部隐藏；展开目录不受影响。
- 文件夹图标表示目录分组，展开/折叠会切换打开和关闭的文件夹图标；图标变为陶土橙表示该目录已收藏并置顶。
- 目录分组右侧的 `+` 会在该目录下新建会话；右键目录分组可以收藏/取消收藏，或直接打开 Windows 文件夹。

### 会话状态图例

| 图标或表现 | 含义 |
| --- | --- |
| Agent 主色图标、浅色背景及「执行中」状态点 | 正在执行任务。图标保持静止，启用动画时状态点间歇呼吸。 |
| 橙色 `⚠` 与待处理文字 | 等待权限批准或用户输入，需要回到该会话处理。 |
| `⚠` / `■` 与失败或中断文字 | 任务失败或已中断，不视为成功完成。 |
| 橙色 `●` | 后台待命或排队，当前没有正在执行的任务。 |
| Agent 主色图标与「等待输入」或「状态未知」 | 会话已打开，通过文字区分空闲和缺少可靠状态。 |
| 灰色 Agent 图标 | 未打开，会话当前没有对应的终端进程。 |
| `─` 完成提示或强调色 `●` | 任务完成动画及独立未读动态；点击会话查看并清除未读提示。未读动态不一律代表任务成功。 |

### 终端和分屏

- 顶部工具栏的「布局」可以切换单屏、上下/左右双屏、三分屏和四分屏。
- 分屏中间的控制线可以拖动，调整左右宽度或上下高度；当前获得焦点的窗格通过细边框标识。
- 窗格下拉框可以把一个正在运行的会话放入该窗格；窗格右侧的 `×` 只清空窗格并按布局收缩，不会关闭会话进程。
- 按住窗格标题栏左侧的 Agent 图标拖到其他分屏，松开即可交换两边的会话；目标为空窗格时直接移入。拖动时目标窗格高亮，取消或拖到窗口外不会改变位置，会话进程和终端输出保持不变。
- 侧栏底部「归档(n)」用于查看和恢复已归档的会话；左下角「有新版本」提示表示发现了可用更新。
- 左键点击终端输出中的文件或目录路径，可选择「直接打开」或「打开文件夹」。相对路径从会话的项目目录起算。

## 亮点

- 多会话并行：会话在后台保持运行，切换项目不会关闭正在执行的任务。
- 灵活分屏：按工作流选择布局，拖动控制线分配空间，适合同时观察多个 Claude 会话。
- 项目管理轻量直接：目录可收藏并置顶、快速打开文件夹，空目录也能提前准备工作区。
- 状态与体验完整：支持会话恢复、归档、主题切换、Shell 选择和新版本提示。

## 前置条件

- Windows 10/11 与 WebView2 Runtime。
- Go 1.25、Node.js 22/npm。
- Claude CLI 在 `PATH` 中；真实 agents/ConPTY 集成测试也需要它。
- Claude 订阅额度使用官方 Agent SDK `0.3.293` 的实验性结构化额度控制接口，需要 Node.js 18+ 与兼容的原生 CLI（验证版本 `2.1.295`）。不兼容、未登录或 API key 等不提供订阅额度的登录方式会显示不可用。Codex 额度使用 app-server `account/read` / `account/rateLimits/read`，不读取认证文件或私有 HTTP 接口。
- Codex 曾验证于 CLI `0.162.0`，并已在 `0.175.0` 上通过隔离集成测试；依赖 `app-server`、`--remote` 和 `--remote-auth-token-env`；支持 PATH 原生 exe 与官方 npm 安装布局；旧进程 PATH 缺少 Codex 时，补查官方 Windows 安装目录及 `CODEX_INSTALL_DIR`，并将已解析程序的目录加入该 Codex 终端的 PATH。Codex 终端复用用户自己的登录、模型和权限配置，应用不自动绕过审批。每个 TheOne 实例按需启动并共用一个原生 app-server，各终端保留独立连接和会话；历史、重命名与额度查询也通过该服务的独立连接完成。本地转发器观察官方状态/用量事件，并通过明确授权的会话引用发送消息；审批仍由对应原生 TUI 处理，各项目继续使用自己的目录与配置。
- 普通构建不要求安装 Wails CLI：仓库提交了 `frontend/wailsjs` 的兼容 wrapper，后端可直接用 `go build`。

## 目录

```
main.go                         Wails composition root：embed、启动、绑定
internal/app/                   Wails App 绑定与业务编排
internal/terminal/              ConPTY 生命周期、输入输出、通用身份与退出快照
internal/state/                 favorites/open-sessions/settings 原子状态存储
internal/session/               ~/.claude/projects 会话解析
internal/agent/                 claude agents watcher 与调试日志
internal/provider/              agent 注册、统一身份、公共契约及缓存
internal/provider/rpc/          共享流式 JSON-RPC 传输
internal/provider/claude/       Claude 适配与 SDK helper
internal/provider/antigravity/  Antigravity ACP、状态、恢复与文件投递
internal/provider/codex/        Codex 原生 RPC、relay、共享服务与引用
internal/winproc/               Windows 隐藏进程与 Job Object
internal/reviewfs/              审核材料安全目录及文件句柄
internal/notify/                Windows 提示音
internal/updater/               GitHub 更新检查、下载、自替换
frontend/src/app/                应用 bootstrap 与统一生命周期
frontend/src/terminal/           终端 controller
frontend/src/agents/             agent 状态 controller
frontend/src/sessions/           会话门面、项目/归档/身份/历史/恢复模块
frontend/src/ui/                 公共弹窗与投递历史呈现
frontend/src/settings/           设置 controller
frontend/src/updates/            更新 controller
frontend/src/state/              前端共享 state
frontend/src/styles/             themes/base/sidebar/menus/terminal 分层 CSS
frontend/src/themes/             终端主题 catalog
frontend/src/api/backend.js     前端唯一 Wails wrapper 边界
frontend/wailsjs/                提交到仓库的 Wails 兼容绑定 wrapper
frontend/test/                   Node 内置测试（纯逻辑与 fake DOM）
assets/                          源资源；syso 留在 main 包目录
docs/maintenance.md              维护、测试与扩展手册
docs/releases/                  按 tag 保存的中文更新说明
```

## 可复现开发命令

自定义通知程序位于「设置 → 通知」，可在等待回答、权限审批或任务完成时调用 Python、Go exe 等程序，通过标准输入传入 UTF-8 JSON。支持事件勾选、工作目录、超时和测试调用；默认关闭，调用结果不写日志。接入本地服务器的示例见 [自定义通知程序](docs/custom-notifications.md)。

「待处理状态变化（含全部清除）」会汇总等待回答、权限审批和任务完成/会话结束未读；全部处理后也会通知程序清除状态。可使用标准库 Python 脚本接入外设灯，见 [Magic Bay Light 通知接入](docs/magic-bay-notifications.md)。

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

`-H windowsgui` 生成 GUI 子系统版本；调试时可去掉它。普通构建与 CI 发布版默认不写应用调试日志；需要本地日志诊断时，显式使用 `-tags "webview2 production debuglog"` 构建，日志写入应用数据目录的 `agents-debug.log`。发布构建不添加 `debuglog` 标签。普通 Go 单元测试使用 fake、临时目录和依赖注入，不需要本机 Claude 会话。真实环境测试明确使用 integration tag：

```powershell
go test -tags integration ./internal/terminal
go test -tags integration ./internal/agent
```

这两组 Windows 集成测试分别依赖真实 ConPTY 和 `claude agents --json`。

## 数据流与状态文件

```
ConPTY 输出 -> base64 -> term:data(token, b64) -> 对应 xterm
键盘输入 -> UTF-8/base64 -> TermWrite -> ConPTY
窗口 resize -> FitAddon -> TermResize -> ConPTY
Claude watcher / Codex 原生通知 / AG 目录观察 -> provider.EventSink -> App 领域事件分发
    agents:update(list) -> 内存状态投影 -> 徽标/未读/完成提示
    history / usage / quota / delivery -> 独立失效事件 -> 对应 controller 补读
前端事件总线 -> 终端/身份/窗格/审核的状态广播；命令与聚焦保持显式同步调用
前端每 30s GetAgents 兜底 -> 只读取 provider 内存快照
```

- `favorites.json` 保存会话 ID、历史显示别名和隐藏 ID；支持原生重命名的 agent 使用原生名称，历史别名不再覆盖它。
- `open-sessions.json` 保存关闭应用时仍打开的历史会话键；旧 Claude ID 原样保留，Codex 使用 `codex:<UUID>`，传给 CLI 的仍是原始 UUID。未确认的临时 Codex token 不写入恢复清单；原生历史和本地持久化均确认后保存 canonical ID。
- `settings.json` 保存 `cmd`/`pwsh` 选择。
- `projects.json` 保存项目工作目录数组和收藏目录数组，格式为 `{"dirs":["..."],"favorites":["..."]}`；`favorites` 可省略以兼容旧文件。项目只是用户选择并保存的目录字符串，不包含额外的项目数据。
- 写入使用同一 Store 锁、项目文件的跨进程锁和临时文件替换；读取损坏或包含空白目录项时返回安全默认并记录诊断。

项目目录由 Wails App 提供 `ListProjects`、`ChooseProjectDir`、`AddProject`、`OpenFolder`、`ListProjectFavorites`、`SetProjectFavorite` 和 `DeleteProject`。目录选择器取消时不保存；添加目录会按规范化完整路径去重，重复添加幂等成功。删除只移除 `projects.json` 中的配置，不删除真实目录、历史会话或终端，并同步移除该目录的收藏；已导入目录的右键菜单提供「移除项目」。重启时导入目录和收藏从 `projects.json` 恢复，历史展示范围以导入列表为准，并保留实际打开或待恢复会话的入口；即使目录当前没有会话或后来已不存在也继续显示；右键任意目录分组都可添加/取消收藏，收藏目录按最近收藏顺序置顶并高亮文件夹图标，目录分组 `+` 复用 `StartNew(dir)`，右键目录分组可直接打开 Windows 文件资源管理器。会话恢复仍以会话自身保存的 `dir` 为准。

项目相关的确定性覆盖包括：项目和收藏持久化往返、收藏最新置顶、损坏或缺失文件的安全读取、规范化重复目录、单行项目区域、空目录分组、导入/取消/右键移除及保存失败边界、目录分组 `+` 的 `StartNew(dir)` 转发、手动导入项目和已打开外部目录的右键收藏及打开文件夹、失效目录启动失败不产生 pending 会话，以及重启恢复时使用会话自身目录。绑定集合和参数转发由 frontend binding test 校验。

可单独运行项目相关检查：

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

## 发布与更新

本版功能与兼容说明见 [v1.8.0 更新说明](docs/releases/v1.8.0-wails.md)。

CI 对 `v*-wails` tag 构建 `TheOne.exe` 并发布 GitHub Release，同时保留 `claude-terminal.exe` 同内容兼容文件供旧版自动更新；`-pre`/`-rc` tag 标为预发布。手动触发可构建 artifact，但不会创建 release。应用更新只选择 `v*-wails` 正式版本，版本通过 `internal/app.Version` 注入。打 tag 前必须提交同名的 `docs/releases/<tag>.md` 中文说明；缺少该文件时 CI 不会发布 Release。

```powershell
$tag = Read-Host '输入新的正式版 tag（例如 v0.11-wails）'
if ($tag -notmatch '^v\d+(?:\.\d+){1,2}-wails$') { throw 'tag 格式错误' }
if (git tag --list $tag) { throw 'tag 已存在' }
if (-not (Test-Path "docs/releases/$tag.md")) { throw '缺少中文更新说明' }
git tag -a $tag -m $tag
git push origin $tag
```

更新会核对 GitHub Release 资产的 SHA256、下载大小和 PE 头，但目前没有代码签名验证；应用目录必须可写。会话清单保存成功后才会结束 ConPTY，重启后恢复。

## 已知限制

- ConPTY/conhost 可能让 Claude 的 `/theme auto` 误判亮色背景；需要在 Claude 内手动 `/theme light`。
- `Ctrl+V`、`Ctrl+Shift+V`、`Shift+Insert` 粘贴；`Ctrl+Enter` 发送 LF。未读状态只保存在内存中。
- pwsh 需要 PowerShell 7 的 `pwsh` 在 PATH；不可用时后端会回退 cmd 并记录诊断。
- Codex 新建空会话虽然已有原生 ID，但可能尚无可恢复记录；发送消息并由官方历史确认保存后才自动加入恢复清单。原生历史查询或本地保存失败时继续等待确认，不使用目录 FIFO 猜测身份。恢复出的终端在原生 TUI 内切换会话后，原会话的终端标识暂被占用；需要先关闭当前终端，再单独恢复原会话。
- Codex 状态只覆盖本应用打开的终端。未完成协议握手或断线时显示「任务状态未知」；软件不会推测外部 Codex 进程的任务状态。
- Codex 用量以实际收到的官方累计快照为准，不解析私有历史文件。CLI `0.161.0` 没有完整历史用量读取接口，恢复旧历史时也未观察到旧用量回放，因此缺少快照时显示暂无数据。关闭终端后仅可保留本次运行内的旧快照，并标为较旧；不把它当成完整账单。项目用量仍只统计 Claude，Codex 请求次数与缓存 5m/1h 细分显示不可用。
- 本地转发器只监听 `127.0.0.1`、使用随机凭据并只接受一个原生 TUI 连接；凭据只进入该终端的子进程环境。关闭分屏窗格仍只清空窗格，关闭终端仅关闭该终端的连接，其他会话继续运行；退出或更新 TheOne 时先保存会话并关闭终端，最后关闭本实例的共享 app-server。服务异常退出后，旧连接报告断开，新打开的连接可启动新服务，不自动重发任务。软件不会停止外部全局 daemon。

更多架构约定、并发边界、测试分层和扩展步骤见 [`docs/maintenance.md`](docs/maintenance.md)。
