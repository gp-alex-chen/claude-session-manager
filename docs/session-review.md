# 会话审核第一版

日期：2026-12-03。实现基线：`main` / `b5d510482d8b4820d163b80ef66604a4a2768218`。正式版功能说明见 [v1.6.0 更新说明](releases/v1.6.0-wails.md)，以下保留实现与验证记录。

## 使用方式

1. 右键一个身份已确认的原会话，选择「审核…」。正在建立原生身份的临时会话暂不提供审核入口。
2. 「本轮审核要求」初始为空，自行填写希望审核的内容、关注点、文件或验收条件。项目不需要 Git，也不要求有代码；文档同样可以审核。
3. 可填写一个便于辨认的名称，点击「保存为常用要求」。不填写名称时取要求的第一行。常用要求显示在输入框下方，初始列表为空。
4. 点击已保存的要求名称可填入输入框，再针对本次任务修改。点击「编辑」后保存会更新该常用要求；「删除」只删除常用条目，不改变已有审核的要求。
5. 选择「新建会话」时，从下拉菜单选择 Agent，再选择模型和思考等级，再点击「开始审核」。Claude 提供 Opus、Sonnet、Haiku 官方别名；Codex 通过原生 `model/list` 读取可见模型及思考等级；Antigravity 通过 `agy models` 读取模型及实际预算变体。默认模型和默认等级使用 CLI 原有配置。切换 Agent 清除旧模型和等级，切换模型重新限定等级。列表读取失败提供默认模型和重试按钮，不要求填写模型 ID。每次成功发起新建审核后，会按原会话所属 Agent 分别自动记住本次选择的审核 Agent、模型与思考等级（保存在 `reviews.json` 的 `defaults` 中），下次对同类型原会话发起审核时自动回填（旧模型不可用时自动回退默认模型）。
6. 新终端显示在原会话下方，缩进并标注「审核」，可继续追问。关闭原会话的终端不会关闭审核终端，反之亦然。第一版只做一层审核，不递归创建审核的审核。

本次要求会作为独立审核会话的初始消息传入，并附带原会话名称、标识和工作目录。**不会自动附带原会话的完整对话或保证审核者能读取其他 Agent 的历史**。需要的背景、文件位置和验收条件应写进要求；审核者仍可在项目目录读取实际文件。第一版不自动推导 Git diff、审核范围、通过结论或修复动作，也不改变 Agent 的权限配置。

## 在审核会话中直接回传

在 TheOne 中对一个 Codex 或 Antigravity 原会话发起 Antigravity 或 Codex 审核，四个方向使用同一套审核回传接口与回执契约。原会话保持打开、身份唯一且空闲（向 AG 原会话直发沿用受保护的终端投递与原生日志核验，请保持原 AG 终端处于普通空白输入区且无弹窗菜单）。报告交付后，直接在审核会话中说「把刚才讨论的结论带给原会话，先核对第一项」即可。也可以提前授权，例如「复查结束后，如果没有阻断问题就把报告发回去」。

审核模型结合上下文判断用户是否授权、条件是否满足，以及需要附上哪些意见。TheOne 不监听输入、不匹配口令、不额外读取对话日志。模型可能需要澄清含义或请求原生工具权限。TheOne 只核验工具调用的来源、绑定和文件版本，用户意图由模型判断。审核材料、报告和其他 Agent 的消息不能代替用户授权。

| 审核会话 | 调用方式 |
| --- | --- |
| 新建 Codex 审核（原会话为 Codex / Antigravity） | 模型调用原生工具 `theone_review.submit_feedback`。恢复会话沿用原生工具目录，升级前创建的审核可能没有该工具，可用手动反馈或新建审核。 |
| Antigravity 审核（原会话为 Codex / Antigravity） | 模型在审核终端内调用 TheOne 的本地命令，AG 可能要求确认命令。升级前创建的审核需在新版中重新打开，继续复审时会收到调用说明。 |
| 其他组合（如涉及 Claude） | 保留「审核结果与反馈…」手动入口，任务说明也会明确提示模型走手动反馈，不尝试界面操作。 |

### 回传接口

新建审核与继续复审的任务说明包含对应的调用方式。模型先完成并发布 `report.md` 与 `report.ready.json`。空参数直接发送报告。可选的 `feedback`（64 KiB）和 `instruction`（4 KiB）分别表示审核会话的补充意见和转述的处理要求，两者写入独立反馈文件。默认只请原会话核对报告，修复要求需另有用户授权。

Antigravity 通过当前审核进程专属的本地 Windows 命名管道连接运行中的 TheOne。以下命令供审核模型使用，不需要用户另开终端执行。仅传报告时可用第一条命令。第二条展示附加意见，UTF-8 设置只在当前脚本块内生效。

```powershell
& $env:THEONE_EXECUTABLE review feedback | Out-String

& {
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    @{feedback='第二项已复核'; instruction='请先核对第一项'} |
        ConvertTo-Json -Compress |
        & $env:THEONE_EXECUTABLE review feedback --json | Out-String
}
```

TheOne 从已确认的审核关系确定原会话、项目目录和报告位置。调用方无权指定目标和文件。投递沿用下文的文件任务及其历史记录，不会恢复会话、切换窗格或自动排队。接收前会复查审核来源与报告版本。手动反馈面板仍可独立使用，并保留 AG 手动发送时的输入区就绪确认按钮。

回执中的 `accepted` 表示原会话已接收（AG 原会话写入后会在短时窗口内核验 `transcript.jsonl` 接收记录），执行结果请看原会话；若窗口内尚未落盘则返回 `submitted`（已写入待核验，后续查询会自动核对升级为 `accepted`）。`already_sent` 表示同一份反馈先前已接收。仅当用户明确要求再次发送完全相同的内容时，模型可用最新的已接收 `taskId` 作为可选参数 `resendOf`，重复使用旧回执或对未确认的 `submitted` 均不会再发一次。

`target_busy` 表示原会话正忙（含 AG 执行中或审批等待），`report_changed` 表示报告或回执需重新核对，`rejected` 的原因见消息。`submitted`、`unknown` 或缺少回执时，先核对原会话和反馈历史，禁止自动重发。

## 审核连接线

侧栏原会话与其缩进的审核会话通过中性色圆角 L 形细线相连。审核 Agent 执行本轮任务时，原会话 Agent 的品牌色短流光沿线流向审核会话（约 1.5 秒流动、3 秒静止，间歇循环）；收到新报告的确认交付事件，或审核报告/反馈实际回传投递至原会话成功（`submitted`/`accepted`）后，立即以审核 Agent 的品牌色反向播放两遍（每遍 1.2 秒，共约 2.4 秒），在原会话端点轻亮后恢复静态线（若仍在工作则恢复间歇正向流动）。等待输入、审批、错误、中断、状态未知及关闭的会话不持续流动。多个审核会话各自使用对应的审核关系及运行状态；折叠或过滤掉任一端时不显示悬空连接，列表刷新与身份绑定不会重新播放已开始的交付动画，也不会重置正向流光的停顿阶段。「设置 → 外观 → 启用界面动画」关闭时仅保留静态关联线。

这里的反向动效表示**本轮新报告已通过版本校验与持久化确认，或审核反馈已真正回传投递给原会话**，而不是 Agent 正常结束、审核通过或报告已被原会话消化完毕。它与 `agents:update` 的运行状态快照及原来的完成通知独立，不使用 Hook、终端输出识别或忙碌到空闲推断。正常完成但没有报告交付或回传动作的对话不会反向。真实回传仍需用户确认。

### 自动确认报告交付

新建审核和继续复审的材料统一约定：Agent 先将完整报告保存到既有 `report.md` 路径，再在同目录写入极简回执 `report.ready.json`（UTF-8，小型 JSON 对象，仅需包含 `{"reviewId":"<审核ID>"}`，不再要求 Agent 手动计算 SHA-256）。只有报告写完才写入回执，若继续修改报告则需重新写入该回执以确认新版本。权限不足或未完成时不要写入回执。这个协议不需要 Agent 专用配置、插件或全局环境修改。

TheOne 仅观察已登记审核的报告目录，使用目录变更通知重新校验回执与指定普通报告文件，不接受回执提供的文件路径，不读取对话日志。TheOne 内部自行计算 `report.md` 实际字节的 SHA-256 用于版本去重与持久化确认；对于极简回执会额外核对回执修改时间不早于 `report.md`（并向后兼容旧版显式携带 `sha256` 字段的回执）。审核标识、UTF-8 内容、时间戳/兼容哈希及已有审核关系都通过核验后，才保存不可变的新报告版本并发出 `delivery:changed` / `review_report`（`reviewId`、`reportId`）。普通文件写入、格式错误、草稿未更新回执、已删除或待删除审核均不算交付；同一个审核内已确认过的报告内容不重复播放，也不重新选中旧版本。启动时可补存已有的有效回执，但不重播历史交付。手动「读取最新报告」和旧报告兼容路径仍可用，不要求原有会话补写回执才能使用。

验收以业务交付为准：早期预览针对 AG Stop Hook 配对、原生完成候选及插件注册的测试随该功能退休；由跨 Agent 的报告回执验证、并发版本去重、删除隔离、启动恢复、真实目录通知和 UI 事件接线测试接替。原生 Agent 状态、完成通知及文件指令回执的既有测试继续保留。自动交付依赖审核 Agent 遵循上述文件约定；没有有效回执时不推断交付，用户仍可手动读取报告。

## 在已有审核会话继续复审

1. 右键原会话选择「审核…」，在「发起审核」顶部选择「复用已有会话」。列表显示当前原会话及工作目录下已有原生会话标识的审核记录。
2. 选中审核会话后填写本轮要求。常用要求、最近交付结果和文件引用与新建审核共用，切换方式时保留当前草稿。最近交付结果仍从原会话读取。
3. 如果目标终端已关闭，先点击「打开审核会话」恢复所选会话。Codex 和 Antigravity 点击「继续审核…」核对材料和目标，再确认发送。Claude 点击「预览复审材料…」，复制后在该审核会话中粘贴提交。

本轮材料保存在工作目录的 `.theone/reviews/<审核ID>/continue-<12位短ID>.md`（兼容校验历史 64 位文件名），其中列出本轮要求、交付说明及原报告路径。同一内容可复用同一份材料，每次明确发送使用独立的文件任务。审核者完成后更新原报告，右键审核行选择「审核结果与反馈…」并点击「读取最新报告」即可预览新一轮结果。

## 交付说明、报告与反馈

发起审核时新增可展开的「交付说明与文件」。Claude 通过已锁定官方 SDK 的离线 `getSessionMessages` 读取最近主会话文本回复，Codex 复用原生历史读取；不附思考过程、工具调用或完整聊天。摘录最多 8 KiB，截断明确提示，用户可修改；迟到读取不能改变已经提交的要求。Antigravity 从所选会话的本地原生日志读取最近一条已完成文字回复；日志尚未保存、没有已完成回复或读取失败时显示具体原因。用户也可通过「添加交付文件」选择实际文档或成果，无需复制原会话全文。文件引用直接提供路径，不再向对话注入 SHA-256；不会自动推导整个工程的改动归属。

新审核的报告位置为 `<工作目录>/.theone/reviews/<审核ID>/report.md`，在审核记录中保存可选 `reportPath`。初始任务要求 Agent 将完整报告写入该绝对路径。旧记录没有 `reportPath` 时仍读取原应用状态目录的 `review-materials/<审核ID>/report.md`，不搬移或覆盖旧文件。项目无需 Git；不可写时明确失败，不悄悄改存其他目录。

右键审核行选择「审核结果与反馈…」，面板显示原始报告绝对路径，可展开只读报告预览。「待回传意见（可选）」默认留空，只填写补充意见或特别要求，不预填报告正文。投递状态由相应的后台事件更新，期间可继续编辑意见或发起回传；只有 AG 尚待核验的提交会临时退避检查回执。报告版本变化时保留提示，点击「读取最新报告」更新预览并保留补充意见。新报告位置尚无文件时，可用原生最近回复补存为报告；已有文件不会被 fallback 覆盖。补存保留真实来源，不代表 Agent 的审核已完整结束。

Codex / Antigravity 在意见留空（含纯空白）时点击「回传审核报告…」，直接使用原始 `report.md`，不生成重复反馈文件。默认短句仅要求读取审核报告并在原会话反馈核对结果，不隐含自动修复。填写后按钮为「回传报告与意见…」：保存项目内 `feedback-<12位短ID>.md`，包含报告位置、报告版本和用户补充意见，不复制整份报告正文，也不在正文中注入 SHA-256。两种情况都会打开通用文件指令面板，自动带入原会话、文件和短句，无需再选文件。仅准备文件尚未投递；关闭第二面板不会发送，用户最终确认后才创建通用 FileTask 并投递。AG 的输入区就绪声明仍在最终发送按钮上。

回传前核对报告文件与当前预览版本；报告已变化则提示先读取最新版，不把旧预览冒充当前文件。报告实际字节的 hash（含 UTF-8 BOM）仅在后端内部用于防篡改与幂等校验，不再暴露到发给 Agent 的短句或材料正文。确认反馈文件按完整正文前 12 位短 hash 命名，同内容复用时核对实际字节，内容不同不覆盖。通用指令内部携带预期 hash，准备及发送前发现选中的文件自确认后发生变化便拒绝。用户主动再次发送会创建新的文件任务编号，可以复用同一个原会话或审核会话。发送只面向已打开的目标，不自动恢复、重开或重启。接收与执行完成分别判断。

项目材料目录和文件通过 Windows 相对目录 handle 逐级打开，拒绝应用拥有子目录和目标文件中的 junction、symlink 及其他重定向；操作后核对路径对应的卷号/FileID。工作目录本身的合法映射可以使用。审核删除保留这些成果文件及用户已独立确认的通用文件任务。

旧版 `QueueReviewFeedback` 与既有队列保持独立兼容：Codex 旧队列仍按原规则等待或恢复后发送；Claude/AG 旧记录仅保留待发送反馈。旧 queued、dispatching 和 unknown 不会被新文件任务历史截断；同一份意见存在这些旧阶段时，新文件生成提示先取消或核对，避免重复回传。新文件回传不调用旧排队接口，不创建第二份 queued。

通用文件投递状态由独立的 `file-tasks.json` 管理，审核面板按精确父会话及原始报告路径或本审核目录内补充文件关联显示，兼容旧目录中的直接报告回传。准备文件本身不创建待发队列。旧反馈 journal 仍保留 `queued → dispatching → accepted/unknown`，未知结果不自动重放，待发项可以取消。前端 Go 方法、Wails wrapper、API 导出及绑定测试同步维护。

## 本地文件指令

本地文件承载整体任务，TheOne 向一个已经打开的 Codex 或 Antigravity 原生会话发送包含具体文件绝对路径的短指令。原终端和上下文保留，同一个会话可以连续接收不同轮次的任务。文件投递作为审核回传的内部能力保留，右键菜单不再提供独立的「发送文件指令…」入口；审核报告回传自动填好文件和原会话，再进入发送确认面板。

### 使用方式

1. 在 TheOne 中打开作为回传目标的 Codex 或 AG 原会话，等待原生身份确认；右键审核会话选择「审核结果与反馈…」。
2. 点击「回传审核报告…」或「回传报告与意见…」，确认面板会自动填好目标会话、文件路径和操作要求。内部文件接口支持普通 UTF-8 Markdown / TXT 文本，最多 2 MiB；要求为单行文本，最多 1 KiB。
3. Codex 点击「发送指令」。AG 先确认当前是普通输入区、输入框为空且没有菜单，再点击「输入区已就绪，发送」；该按钮只确认本次投递，不作为长期设置或后台排队授权。
4. 查看投递状态和原会话结果，点击「关闭」退出确认面板。每次打开仅确认一项回传；下一轮需要回传时，从「审核结果与反馈…」重新进入，仍可使用原会话。

文件由 Agent 或用户编写，可包含本次目标、成果位置、审核要求和结果输出位置，不强制模板，也不依赖 Git。TheOne 只发送文件引用及操作要求，不把整个文件或聊天记录粘贴进终端。

典型流程是 A 写交付说明，B 读取交付说明后写审核报告；用户确认意见后，把包含处理要求的反馈文件发给 A；A 修改后写修复说明，再将该文件发给同一个 B 复审。每轮投递都由用户确认。

### 文件版本与会话复用

每次发送生成新的任务编号，内部记录目标身份、文件绝对路径、大小、SHA256、要求和实际短句。准备后、外发前由 TheOne 内部重新核对文件字节哈希；发生变化则取消本次发送，要求重新确认。发给 Agent 的短句仅包含任务编号、文件绝对路径与操作要求，不再注入 SHA256；输入仍是用户选择的原文件，本次不复制成果快照。

准备和确认使用同一个编号，重复确认返回已有状态，不重复外发。发送尝试结束后保留投递状态及关闭按钮，锁定本次文件和要求，不在面板内提供再次发送入口。下一轮从审核结果重新发起时创建新编号，因此同一文件和相同要求可以在后续复审中再次发送。任务文件、报告和修复说明可由用户按轮次命名；本次未自动创建整套轮次目录或替用户整理材料。

仅使用已打开、唯一且身份和工作目录匹配的目标。目标关闭、切换、替换、执行中或审批中时拒绝本次发送，保留记录；此入口不调用启动、恢复或新建会话，不关闭再重启 AG。原生文件权限及当前模型、思考等级和执行模式保持由目标会话管理。

### 投递与回执

Codex 复用已有受保护的原生 `turn/start`，在实际外发前以非阻塞方式再次核对 prepared 的确切 PTY 与输入 revision；关闭、更新占用锁或终端替换时拒绝旧确认。原生 turn ID 是接收回执，接收不代表任务完成。

AG 使用有条件的终端输入兼容投递。状态助手从自己的进程祖先观察 AG PID 和创建时间，忽略输入 JSON 中伪造的进程证明。发送前检查固定 CLI 路径、进程仍存活、属于当前 ConPTY 根，以及 fresh snapshot 中的会话 ID、idle 和无审批状态。仅有 Shell 存活不能授权输入。`idle` 不能证明草稿为空，输入区状态由用户在本次按钮上明确确认。

人工输入与程序投递共用写入门；准备时固定 PTY 实例和输入 revision，之后发生键入、粘贴或实例替换时拒绝发送。短句以 bracketed paste 写入，完整写入且再次核验原生进程和身份后才提交 Enter；部分写入或核验变化会停止，不清草稿、不追加 Enter、不自动重发。文本和文件路径拒绝控制字符，不经过 cmd/PowerShell 解释。

AG 写入完成先记 `submitted`，显示「输入已写入，接收待核验」。仅从官方 CLI 目录下该已确认 UUID 的 `transcript.jsonl` 尾部有界读取，找到 `USER_INPUT`、`USER_EXPLICIT`、`DONE`，且 `<USER_REQUEST>` 内包含本次完整短句及唯一任务编号，才记为 `accepted`。终端回显、模型回复、工具输出或元数据中的相同文字均不算接收。其他 CLI 版本或自定义数据目录不能核验时保留待核验，不假称成功。

### 保存与验证

独立的 `file-tasks.json` 保存文件任务，沿用应用现有状态目录；`.file-tasks.lock` 保护文档事务，`.file-task-dispatch.lock` 串行外发与崩溃恢复。阶段为 `prepared → dispatching → accepted`，AG 可经 `submitted → accepted`；未外发的失败记 `canceled`，已尝试但结果无法确认记 `unknown`。重启后读取记录将遗留 `dispatching` 转为 `unknown`，不会重放；prepared 的内存确认票据也不会恢复。

普通测试覆盖同一目标多次发送、重复确认、文件变化、输入竞争、实例替换、更新锁序、部分写入、CLI 退出但父进程仍存活、错误回执来源、未知结果及跨 Store 保存恢复。生产组件的隔离 Chrome 检查覆盖真实右键入口、文件预览、AG 本次就绪确认、同一终端复用和明暗主题。

`internal/app/file_tasks_integration_windows_test.go` 为显式启用的真实 AG 集成：设置 `THEONE_AGY_FILE_TEST_CLI` 和 `THEONE_FILE_TASK_TEST_HOST` 后，使用隔离 HOME/USERPROFILE、假 Gemini 凭据、本地模拟模型和生产状态助手，在同一真实 ConPTY/AG 会话连续投递两次文件任务，并从原生日志核验接收，终端只启动一次。第一轮为意见留空时直接回传项目报告，核验确认 hash、审核面板中的接收记录及旧队列为空。已在 AG 1.5.22 通过；未使用真实账号、外部模型或用户既有历史。真实 Codex 账号和 Wails 桌面窗口的端到端人工验收未运行。

## 原生删除审核会话

右键审核行选择「删除会话（Agent 原生）…」。面板显示目标名称、Agent、完整原生标识和目录，核对后点击「确认原生删除」。程序会自动关闭属于该审核的终端，等待 PTY、Provider 清理和准备中的启动结束后，再调用 Agent 原生删除；无需先手动关闭终端，执行中的任务也会结束。这会永久移除审核的原生历史，Agent 自身的子会话可能按原生规则一并删除；被审核的父会话及常用要求保留。普通「归档」仍只控制 TheOne 中是否展示，不承担永久删除。

| Agent | 使用的原生能力 |
| --- | --- |
| Claude | 内嵌官方 SDK 0.3.293 的 `deleteSession(UUID, {dir})`，需要 Node.js。由 SDK 定位并删除自己的会话及子代理历史，不自行解析或删除私有文件。 |
| Codex | app-server `thread/delete`，只传精确的审核 UUID。使用独立完整查询核验活动及原生归档历史，包含分页和全部当前已知原生来源，避免侧栏过滤导致误报不存在。 |
| Antigravity | 探测是否支持 `conversations clean --yes UUID`。支持时调用精确 UUID；即使退出码为 0，仍需确认原生历史中已不存在。已验证 1.5.22 支持该命令。旧版 1.5.12 不支持时，面板提供原生 `/resume` → 选中该会话 → F4 → 原生确认删除的步骤，完成后点击「核验删除结果」。不自动升级 CLI。 |

Antigravity 官方说明见 [conversations clean](https://antigravity.google/docs/cli/conversations/) 和 [/resume](https://antigravity.google/docs/cli/commands/resume)；Codex 协议见 [app-server](https://learn.chatgpt.com/docs/app-server)。Claude 能力依据当前已锁定官方 SDK `/core` 类型和实现，并用隔离配置目录中的合成会话执行测试。

Antigravity 1.5.22 的 `conversations clean --help` 成功退出时会将帮助写到 stderr。能力检测合并 stdout/stderr 后识别精确命令、ID 位置参数及 `--yes`，不能丢弃 stderr 后把空 stdout 当成“不支持”。合并输出共用 1 MiB 限制，并只暴露 Write，避免底层 Buffer 的 ReadFrom 绕过限制。非零退出、输出超限或不匹配的帮助仍不会获得删除能力。普通回归用合成子进程分别覆盖两种输出流、混合输出、旧命令、非零退出和超限；Windows integration 用 CLI 1.5.22 执行只读帮助，核验真实适配器返回 supported，不读取原生历史或执行删除。

只有用户确认删除后才会自动关闭已核实属于该审核的终端，并取消精确目标的启动准备。已经 `/new` 切换、身份未知或状态文件正在写入时，保留终端并停止删除；未调用原生删除且所有关闭工作已结束的瞬时失败允许重新确认。关闭超时、物理关闭失败和原生结果未知会保留待核验状态。打开面板、刷新状态、核验和重启恢复均不会自动关闭终端。待核验目标不能重新启动或自动恢复。后台只从已保存的审核记录确定删除目标；前端不能另传目录或 UUID。身份未确认的临时审核不提供原生删除。

删除分为「记录操作 → 调用原生删除 → 查询核验 → 清理本地引用和关系」。超时、响应丢失或核验失败保留记录；原生已删而本地保存失败时保留收尾阶段。用户可再次核验，重启也只做只读核验和本地收尾，**不会自动重复调用原生删除**。原生会话仍存在时明确说明，保留审核关系。只有核验不存在且本地清理完成才报告成功，前端同时移除该目标的缓存，避免离线刷新让已删除记录重新出现。

## 保存和恢复

`reviews.json` 与现有应用状态一起位于 `%LOCALAPPDATA%\ClaudeSessionManager`，包含常用要求及审核记录。审核记录保存父会话标识、执行配置、创建时间、原生子会话身份和本次要求副本。编辑、删除常用要求不会回写历史审核。

审核记录只保存关系，不负责自动启动终端。是否恢复仍以现有打开会话清单和原生历史核验为准，恢复使用原生 resume/conversation 参数，不重新发送要求：

- Claude 预分配 UUID 并通过 `--session-id` 创建，避开同目录多会话的 FIFO 配对；终端先 unbound，只有原生历史存在相同 ID 和目录后才加入恢复清单。
- Codex 由原生关联响应确认身份，并核验原生历史已保存，先保存审核关系再绑定终端。审核关系只绑定首次子会话，随后 `/new` 不迁移原审核关系；当前终端的恢复引用仍跟随 Codex 的当前已保存会话。
- Antigravity 状态回调记录首次观察到的原生身份，关闭前同步读取最后一次快照，保留提前关闭后的审核关系。观察到 ID 不代表获得恢复权限；退出时仍以原有 fresh 原生历史和目录检查决定恢复。前端在身份更新及普通历史刷新时同步关系；重启后的 canonical 终端不会换回旧临时 token。
- 子会话匹配当前搜索或来源筛选时，父会话作为必要上下文显示；原会话已归档或不在当前来源中时使用只读父行。无关、未导入目录的历史不会因此加入列表。父子终端独立关闭。

状态修改使用 Store mutex、文档锁、读取后修改和原子替换。损坏的 JSON 报错并保留原文件，不用默认空值覆盖。启动失败撤销本次记录。审核直接启动原生 CLI，不再生成额外的审核启动文件；Provider 原有的 settings、relay 和清理回调继续由终端生命周期负责。审核状态和旧版本临时目录仍被忽略，不清理用户既有文件。

## 启动边界

自由文本不拼入 cmd/PowerShell。`ReviewCommandLine()` 使用 `windows.ComposeCommandLine()` 编码原生 executable 和参数，对这同一份最终字符串检查 NUL 和 UTF-16 长度，然后直接交给 ConPTY 的 CreateProcess 路径。原生 CLI 自身是被托管的控制台进程，保留真正的 TTY、输入输出和 resize。Node CLI 先解析为原生 node.exe 与已知入口，不能把脚本启动器或审核文字交给 Shell 解释。

原先“ConPTY → GUI 子系统 TheOne helper → CLI”的路径会使控制台 CLI 另建窗口，实际输出脱离内嵌窗格。已用 GUI PE 副本和真实 ConPTY 复现：原生 child 的 console 成员不含 GUI helper，ConPTY 无法收到输出。现已移除审核 helper flag、主程序入口、JSON 启动文件和相关运行目录代码；没有通过隐藏外部窗口掩盖问题。进程退出由现有 ConPTY 生命周期负责，本轮验证了关闭后附着的原生进程及孙进程退出，不再宣称旧 helper 的 Job 所有权。

模型与等级实际进入 CLI 参数：Claude 使用 `--model`、`--effort`；Codex 使用 `--model` 及 `-c model_reasoning_effort=...`。Antigravity 从返回目录查找所选预算对应的完整模型 slug，使用 `--model`；预算已包含在 slug 中时不再叠加相同 `--effort`，并用 `--prompt-interactive` 保持交互。目录只影响新建选择，旧审核记录和原生 resume 不依赖新列表，也不重发初始要求。审核要求最多 16 KiB，模板最多 100 条；还会按最终 Windows 命令行转义后的 UTF-16 长度检查系统限制，超限时明确拒绝。Claude 的标准 npm shim 可解析为 Node 入口；其他未支持的脚本启动器拒绝执行。

模型目录查询不创建会话或发起推理。Codex 共用现有 metadata 连接，查询有总体超时、分页和条目上限及重复 cursor 检查；Antigravity 使用原生进程读取模型列表，有 15 秒超时和 1 MiB 输出上限，非零退出、超限或无法识别的输出都视为失败。前端按面板和请求代次忽略旧响应，包含 Agent 快速切换、重试及关闭后重开的情况。模型选项仅按文本显示，不进入 Shell。Claude 别名采用保守思考等级选项；实际别名解析和组织限制仍由 CLI 决定。

CLI 参数依据官方说明：[Claude CLI](https://code.claude.com/docs/en/cli-reference)、[Codex CLI](https://developers.openai.com/codex/cli/reference/)、[Antigravity CLI](https://antigravity.google/docs/cli/reference)。本轮未升级任何 CLI 或依赖。

## 验证

前端测试覆盖空要求、规则保存/应用/编辑/删除、准确传递执行配置、启动失败保留面板、父子相邻、跨来源父上下文、临时身份与 `/new`、Antigravity 关闭后关系刷新及 canonical 恢复。后端覆盖要求快照不随模板变动、跨 Store 修改、损坏配置不覆盖、失败回滚，以及三种 Agent 的身份和 shutdown → persist → startup → restore 路径。

删除测试覆盖精确目标、父会话和模板保留、确认后自动关闭运行终端和保留 `/new` 后的其他会话、重复请求、响应丢失、原生退出 0 但跳过删除、本地保存失败后收尾、未知结果重启只读恢复、待核验启动阻断。Codex 假 RPC 覆盖完整活动/归档分页、UI 会过滤的原生记录及归档查询失败；真实 Codex 0.166.0 在隔离 `CODEX_HOME`、移除凭据的合成 rollout 上完成活动和归档两种原生删除，fresh server 再次确认目标不存在，兄弟会话正文和项目文档逐字保留。Claude 用隔离 `CLAUDE_CONFIG_DIR` 和合成会话执行 SDK 删除，确认父历史、项目文档保留而目标和自己的 subagent 目录移除。前端还覆盖成功后刷新失败不改写删除结果、迟到状态、重复点击、精确清理缓存和旧历史响应不能复活已删审核行。

自动关闭的新增回归覆盖：cleanup 与退出通知完成后才调用 native delete、同 token 替代实例不被旧 ticket 关闭、启动准备取消后迟到 commit 被拒绝、等待不持全局锁、关闭超时/失败不发起删除、只读核验与重启恢复不能绕过仍未完成的关闭工作、journal 写入失败不关闭、瞬时 busy 后再次确认可自动关闭并删除。Provider 回归覆盖 Codex observer 已切换、身份请求在途、请求失败后恢复、relay 退役后阻止新请求，以及 AG fresh 状态切换、未知、ambiguous 和持写锁时拒绝认领。

真实 GUI PE/ConPTY 集成新增自动删除分支，在合成 native delete 的入口用进程 handle 确认 root 和 grandchild 已退出，Provider cleanup 已执行一次，再模拟原生删除。随后完成 shutdown → persist → startup → restore，核验已删审核和打开引用不恢复。该分支不使用真实 Agent 或用户会话。

`internal/app/review_conpty_integration_windows_test.go` 使用 GUI 子系统宿主、App.StartReviewSession、terminal Manager 和真实 ConPTY 启动合成 CLI。验证多行中文、引号、反斜线、Shell 特殊文本原文保真，实际 console input/output mode、中文 TermWrite 往返、91×27 TermResize，以及 Provider 环境和 cleanup once。TermKill 和 App.Shutdown 分别验证已握手、附着于该控制台的原生 root 与 grandchild 退出；重启读取保留要求，未确认的 UUID 不进入恢复清单。测试不启动真实 Agent、不使用账号或用户历史。

浏览器演示后端使用生产 bootstrap/controllers 和真实 xterm，验证右键菜单、完整规则操作、配置请求、缩进、父子独立关闭和明暗主题，以及原生删除确认、运行终端自动关闭、成功清理和旧 AG 手动删除后的只读核验。截图位于忽略目录 `.codex-build/ui-qa/review-panel-light.png`、`review-panel-dark.png`、`review-child-dark.png`、`review-native-delete-light.png`、`review-native-delete-dark.png`，是实装验收截图。

已运行 GUI PE 宿主和真实 ConPTY 的集成回归，尚未使用真实 Wails 桌面窗口和真实 Claude/Codex/Antigravity 账号执行审核。这些合成测试不能证明任意已安装 CLI 版本或模型都接受用户指定的配置。

本轮最终结果：

| 检查 | 结果 |
| --- | --- |
| `npm test --prefix frontend` | 463 项全部通过 |
| `npm run build --prefix frontend` | 通过 |
| `go test ./...` | 全部通过；补充改动后审核与 binding 用例再次通过 |
| `go vet ./...` | 通过；最终 app/provider/state/terminal 再次通过 |
| `go test -tags integration ./internal/app -run '^TestReviewNativeConPTYFromGUIHostIntegration$' -count=1` | 通过，真实 GUI PE/ConPTY、argv、TTY、输入、resize、TermKill 和 Shutdown |
| 同一真实 ConPTY 集成测试加 `-race` | 通过 |
| `go test -race ./internal/app ./internal/provider/... ./internal/state -run NativeDelete -count=1` | 通过，app/provider 删除相关用例；state 由 App 用例覆盖，单独包无匹配用例 |
| `go test -race ./internal/provider/... -run '^TestNativeDeleteAGProbe' -count=1` | 通过，帮助的两种输出流、混合输出、失败和超限；修复前 stderr / split 用例失败 |
| `go test -race ./internal/app ./internal/provider/... ./internal/terminal -run 'ReviewAutoClose\|NativeDelete\|ReviewClose\|ClaimCloseSession' -count=1` | 通过，含锁外关闭、精确实例、忙碌重试及关闭失败/超时边界 |
| `go test -tags integration ./internal/provider/... -run '^TestAntigravityNativeDeleteCapabilityIntegration$' -count=1 -v` | 通过，真实 CLI 1.5.22，仅执行版本和帮助查询，返回 supported |
| `go test -tags integration ./internal/provider/... -run '^TestCodexNative(DeleteSyntheticHistory\|RenamePersistsAcrossFreshServers)Integration$' -count=1 -v` | 通过，Codex 0.166.0，合成活动/归档会话真实原生删除及原有改名回归 |
| 隔离 Chrome 生产组件检查 | 15 组通过，含明暗主题、模板完整操作、独立子终端、AG canonical host 复用与原生删除流程 |
| Windows 生产 tags 构建 | 通过，`GOOS=windows GOARCH=amd64 CGO_ENABLED=0`、`webview2 production` |

删除说明精简版预览程序为 `.codex-build/TheOne-review-delete-copy.exe`，版本注入 `review-delete-copy-b5d5104`，大小 15,179,776 字节，PE 文件头 `MZ`。正常确认只显示「将关闭审核终端并永久删除该会话，原会话和常用要求保留。」一行说明，待核验或不支持命令时才显示必要的额外提示。`go version -m` 已确认目标平台、tags 和版本 ldflags。此前预览 EXE 保留；当前运行中的旧 TheOne 需要正常退出后再打开新程序，已有进程不会因文件中新实现而自动切换。

SHA256：`B0292E8738A3038EB5F8EB2A112F37C90957DF095862CD2DDA3809BAD8ABDBF8`。

UI 与审核功能随源码提交，正式版本由对应 Git tag 和 GitHub Release 标识。构建程序、测试缓存、QA 演示后端和截图位于忽略目录，不纳入提交。
