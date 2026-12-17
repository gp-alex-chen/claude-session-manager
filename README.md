# TheOne

一个程序，管理多个 Agent。TheOne 是 Windows 原生 **Claude / Codex / Antigravity** 多会话终端管理器：左侧按项目分组管理、恢复与归档会话，右侧基于 Go/Wails v2、xterm.js 与 ConPTY 提供可自由分屏的原生 CLI 终端。

## 核心功能

- **多会话原生终端与混合分屏**：Claude、Codex、Antigravity 运行在各自原生 ConPTY 中，后台保活互不中断；支持单屏、双屏、三分屏、四分屏，可拖动调比、拖拽图标交换窗格，点击终端内文件路径可直接打开。
- **跨 Agent 会话与项目管理**支持导入项目目录、收藏置顶、搜索、来源筛选与归档。侧栏与分屏快捷选择器按项目分组，同名项目用上级目录区分。组内会话和归档列表按「已打开优先 → 跨 Agent 更新时间倒序」排列，正常退出或更新后自动恢复已确认的会话。
- **状态感知与系统提醒**：会话图标实时显示执行中、待审批/待输入、失败、中断与未读动态；Windows 任务栏支持待审批叹号与完成数量角标，并可在「设置 → 通知」接入自定义外部程序或外设灯。
- **Token 用量与订阅额度**：窗格标题栏展示会话累计 Token 与请求/缓存明细；侧栏底部支持跟随当前会话或固定查看 Claude / Codex / Antigravity 订阅额度（Codex 支持按需查看和使用重置卡）。
- **原生重命名与会话引用**：Claude / Codex 重命名直接同步原生历史（Antigravity 使用本地别名）；支持把已有 Codex 会话拖入新建 Codex 终端进行原生引用。
- **独立会话审核**支持跨 Agent 审核、继续复审、保存常用要求、双向流光提示、报告版本确认和原生删除。当原会话是 Codex 时，可直接在 Antigravity 或新建的 Codex 审核会话中说「按刚才讨论的意见反馈给他」，由审核模型调用 [TheOne 回传接口](docs/session-review.md#在审核会话中直接回传)。
- **外观、Shell 与在线更新**：支持日间/夜间 UI、8 套终端主题、动画总开关、`cmd` / `pwsh` 切换；应用内更新仅检查 GitHub Releases 的 `v*-wails` 正式版本（最新变更见 [v1.9.0 更新说明](docs/releases/v1.9.0-wails.md)）。

## Agent 能力速查

| Agent | 实时状态与任务栏提醒 | 会话 Token 用量 | 订阅额度 | 重命名与退出恢复 |
| --- | --- | --- | --- | --- |
| **Claude** | 状态、审批与完成提醒 | 会话与项目累计 | 订阅额度（15 分钟自动刷新） | 原生重命名（需 Node 18+）；自动恢复 |
| **Codex** | 原生事件状态、审批与完成提醒 | 实时推送会话用量 | 订阅额度 + 按需重置卡 | 原生重命名；历史确认后自动恢复 |
| **Antigravity (`agy`)** | 状态行回调（完成通知暂未开放） | 原生日志增量推送 | 随终端状态行回调更新 | 本地别名；退出核对已确认会话后自动恢复 |

## 快速使用

1. **准备环境**：Windows 10/11、已安装 WebView2 Runtime，以及至少一个已安装、登录并加入 `PATH` 的 `claude` / `codex` / `agy` CLI。
2. **下载运行**：从 [Releases](https://github.com/gp-alex-chen/claude-session-manager/releases/latest) 下载最新的 `TheOne.exe` 双击运行。
3. **导入项目并开终端**：点击左侧「项目」旁的 `+` 导入工作目录；点击目录右侧 `+` 展开环形菜单选择 Agent 新建会话，或点击历史会话直接恢复。
4. **常用操作**包括在顶部工具栏切换分屏布局、收起侧栏与切换主题。拖动工具栏上的项目名或空白处可移动窗口，双击可最大化或还原。点击窗格标题可按项目切换会话。
5. **管理项目与设置**时，右键目录可收藏、打开文件夹或移除导入（保留本地文件）。在左下角「⚙ 设置」配置主题、Shell、通知与更新。

> 应用数据统一保存在 `%LOCALAPPDATA%\ClaudeSessionManager`（与 exe 位置无关）；`WebView2` 缓存位于其子目录。

## 从源码构建

前置依赖：Go 1.25、Node.js 22 / npm（仓库已包含 `frontend/wailsjs` 兼容绑定，普通构建无需安装 Wails CLI）。

```powershell
cd frontend
npm ci
npm test
npm run build
cd ..

go test ./...
go vet ./...

New-Item -ItemType Directory -Force .codex-build | Out-Null
$env:GOOS = 'windows'; $env:GOARCH = 'amd64'; $env:CGO_ENABLED = '0'
go build -tags "webview2 production" `
  -ldflags "-s -w -H windowsgui -X github.com/gp-alex-chen/claude-session-manager/internal/app.Version=dev" `
  -o .codex-build/TheOne-dev.exe .
```

### UI 样式开发热更新

开发或微调前端样式时，无需每次改完 CSS 都重编 Go 可执行文件。最简方式是一键启动脚本（自动起前端监听、按需编译并拉起带 DevTools 的开发窗口，关闭窗口或按 `Ctrl+C` 时自动清理监听进程）：

```powershell
# PowerShell 一键启动（资源管理器里也可直接双击 scripts\dev-hotreload.cmd）
.\scripts\dev-hotreload.ps1

# 可选参数：-Rebuild 强制重编 Go exe；-GoRun 改用 go run 直跑看后端控制台日志
.\scripts\dev-hotreload.ps1 -Rebuild
```

也可以手动分终端运行：

```powershell
# 终端 1：实时监听并构建前端 dist/main.js、dist/main.css，并在首次构建成功后持续同步 dist/index.html
cd frontend
npm run watch

# 终端 2：待首次构建完成后，指向本地 dist 目录启动
$env:THEONE_FRONTEND_DIR = "$PWD\frontend\dist"
.\.codex-build\TheOne-hotdev.exe

# 或直接运行并开启 WebView2 DevTools（Ctrl+Shift+F12 呼出开发者工具）
$env:THEONE_FRONTEND_DIR = "$PWD\frontend\dist"
go run -tags "webview2 production devtools" .
```

启用 `THEONE_FRONTEND_DIR` 后，Wails `AssetServer` 会以无缓存模式读取该目录（目录无效、缺少 `index.html` 或其引用的本地脚本/样式依赖缺失时自动告警并回退内置资源）；后端通过 `winwatch` 监听 `main.css` / `main.js` / `index.html`（整目录替换后自动重绑）并按内容哈希分流：仅 `main.css` 变更时推送 `dev:css-updated`，前端无刷新热替换样式表、不断开运行中的 PTY 终端；`main.js` 或 `index.html` 内容变更且入口产物完整非空时推送 `dev:reload`，前端先落盘偏好再自动执行受控页面重载。

## 常见提示

- ConPTY 下 Claude 的 `/theme auto` 可能误判亮色背景，可在 Claude 内手动执行 `/theme light`。
- 终端支持 `Ctrl+V` / `Ctrl+Shift+V` / `Shift+Insert` 粘贴，`Ctrl+Enter` 发送换行（LF）；未读标记仅保存在本次运行内存中。
- 支持 `Alt+X`（兼容 `Ctrl+Shift+P`）呼出命令面板，按当前会话与工作区动态列出发起/继续审核（展示记忆的默认审核配置）、审核反馈、会话操作、新建会话、分屏布局、主题与设置等命令；审核输入框支持 `Ctrl+Enter` 快速发起。
- 选择 `pwsh` 需要 PowerShell 7 在 `PATH` 中，不可用时自动回退至 `cmd`。

## 专题文档

- [维护、架构与发版手册](docs/maintenance.md)：目录结构、数据流、状态文件、测试与 CI 发版规则
- [Antigravity 接入说明](docs/antigravity.md)：安装、状态回调、ACP 历史、用量统计与恢复边界
- [会话审核与交接闭环](docs/session-review.md)：发起审核、报告交付流光、继续复审与原生删除
- [拖入会话引用](docs/session-references.md)：Codex 拖拽引用与动态工具说明
- [原生重命名](docs/native-rename.md)：Claude / Codex 原生重命名机制与依赖
- [自定义通知程序](docs/custom-notifications.md) / [Magic Bay Light 接入](docs/magic-bay-notifications.md)：外部通知协议与外设灯示例
- [历史版本更新说明](docs/releases)：按 tag 归档的中文发布日志
