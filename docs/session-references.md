# 拖入会话引用

TheOne 支持在 **Claude / Codex / Antigravity** 三家 Agent 之间任意互拖（含跨项目拖拽）引用已有会话。松开鼠标时，TheOne 会通过纯本地规则从原生历史记录提取多轮纯文本对话快照写入目标终端工作区的 `.theone/refs/` 目录，并将单行引用插到目标终端草稿中，不会自动发送或清空已有输入。

## 使用方法

1. 打开目标终端（任意项目的 Claude、Codex 或 Antigravity 均可），等待原生输入区就绪。
2. 从侧栏任意项目下拖起已持久化的非临时会话（Claude / Codex / Antigravity），拖到目标终端正文区域松开。
3. TheOne 自动导出多轮纯文本 Markdown 快照到目标项目下的 `<目标项目>/.theone/refs/<provider>-<sessionId>.md`，并确保 `<目标项目>/.theone/refs/.gitignore`（内容为 `*`）存在，避免污染目标 Git 仓库。
4. 目标终端输入框自动插入单行引用草稿（末尾带空格、不回车）：
   ```text
   [引用 <Agent>「<会话名称>」(<会话ID>) → <目标项目>\.theone\refs\<provider>-<sessionId>.md]
   ```
5. 补充你的具体任务指令（例如「请读取上面引用的音频排错会话，整理成一份踩坑教程」），按回车提交即可。目标 Agent 会直接用自身的文件读取工具读取该 `.md` 文件。

窗格标题栏的 Agent 图标拖动仍用于交换分屏位置；会话引用从侧栏的会话行拖起。禁止将当前会话拖入自身终端，审核上下文占位行和未持久化的临时会话不可拖起。

## 快照提取规则与安全边界

- **零模型调用、零 Token 消耗**：三家全部采用确定性的纯本地官方来源提取，不启动新 Agent，不调用任何大模型：
  - **Claude**：通过内置 `@anthropic-ai/claude-agent-sdk` 官方离线 `getSessionMessages(sessionId, { dir })` 提取主会话 `user` / `assistant` 文本块（过滤 `thinking`、`tool_use`、`tool_result`、子 Agent、sidechain 与 meta 消息）。
  - **Codex**：通过官方 `thread/turns/list` 分页拉取 `userMessage` / `agentMessage` 文本并按时间正序合并。
  - **Antigravity**：直接读取官方本地 `transcript.jsonl`（尾部 16 MiB 上界），提取已完成的 `USER_INPUT`（剥离 `<USER_REQUEST>` 外壳和附带元数据）与 `PLANNER_RESPONSE` 正文，按 `step_index` 去重排序。
- **结构与体积控制**：快照包含元信息头（Agent、会话 ID、原项目目录、导出时间、导出范围）、**对话轮次目录**与按轮组织的 `## 第 K 轮` 正文；单条消息上限 16 KiB，正文总预算 160 KiB，超长会话自动保留首部（约 25%）与尾部（约 75%）核心轮次并在正文显式标注省略轮次范围，同时在顶部目录保留完整话题脉络。再次拖入同一会话会覆盖刷新快照为最新内容。
- **文件系统与终端安全**：目标项目目录由后端从存活终端 `terminal.Manager.Dir(token)` 权威取得；写入通过 `reviewfs.WriteRef` 的 Windows 相对句柄与 `OBJ_DONT_REPARSE` 校验，拒绝 `.theone`、`.theone/refs` 或目标文件的符号链接/联接点重定向；插入草稿的文本严格过滤控制字符与换行，防止终端序列注入，且复用既有的晚到响应保护（目标终端关闭、切换或身份变化时丢弃粘贴）。

---

## 附：Codex 原生动态工具后端能力（`ReferenceCodexSession`）

后端仍保留了针对 Codex 0.162.0 官方 app-server 动态工具命名空间 `theone_threads`（`list_references` / `read_thread` / `send_message_to_thread`）及 `ReferenceCodexSession(token, key)` 能力与回归测试；前端拖入交互已统一采用上述三家一致的 Markdown 快照路径。

回归测试使用临时目录、伪造历史与合成凭据，不读取真实用户会话，也不调用外部模型：

```powershell
go test ./internal/reviewfs ./internal/terminal ./internal/provider/... ./internal/app ./internal/state
npm test --prefix frontend
go test -tags integration ./internal/provider/... -run 'TestCodexReferenceNativeDeliveryIntegration|TestCodexNativeTools|TestNativeToolSends|TestCodexShared' -count=1 -timeout=120s
```
