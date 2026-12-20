# 产品设计

本文定义预期体验与验收标准。实现说明和已执行的验证从[项目文档索引](docs/README.md)查阅。

## 要解决的问题

DSH 已有官方 ACP 子代理后端，但它一次只能启动一个固定命令，使用该 agent 的默认模型，
且标准委派工具不能把模型或 effort 传给 ACP provider。
用户需要同时接入多个厂商的 agent，并在每次委派时选择模型与推理档位，而不是为每个组合维护一套工具。
官方后端在进程收尾和递归上限上更完整，本插件按同样形状实现这两点，并保留后台委派。

## 目标体验与边界

插件用同一套 ACP v1 协议内核同时提供两种能力：
**单次子代理委派**（`ask_acp` 与 `/acp-<profile>`）与**交互式多轮 ACP 会话**（中控台会话导航与 DSH 主面板）。

### 一、单次子代理委派（`ask_acp` 与 `/acp-<profile>`）

一个 `ask_acp` 工具覆盖所有配置的厂商。调用方选择 `profile`，并可选择 `model` 与 `effort`；
插件启动对应 profile 的子进程，建 ACP 会话，应用模型与 effort，执行一次任务。
默认调用立即返回子 agent 名字，答案在子 agent 结束时以完成通知回到父会话；
传 `wait: true` 时工具保持打开，直接返回最终文本。
每个配置的 profile 对应一条带 `acp-` 前缀的斜杠命令（如 `/acp-codex <任务>`）。
在 Web 输入框开头键入 `/`，每个目标只占一行。原生智能体图标旁显示当前语言的动作标题，例如「委派给 Codex」，
灰色别名 `acp-codex` 提示直输写法，右侧说明任务在后台执行、完成后通知当前会话。
按动作词、目标名称或命令名都能找到同一项。选中后等待用户填写任务，恢复草稿也不触发委派。
用户可在输入框直接发起后台委派，沿用该 profile 的默认模型、effort 与可选时限，
立即收到含 profile 名与子 agent 名字的启动回执，无需先经过父会话模型，也不改变当前会话运行的 agent。
命令启动子 agent 后，还会向父会话注入一条模型可见的 notice，记录命令、profile、子 agent 名和完整任务。
这条 notice 不唤醒空闲的父 agent；它在下一个请求步进入上下文，通常与子 agent 的完成通知同批到达，
因此父模型看到完成通知时已经知道交办的是什么。
用户可为委派提供简短标题，以便同时运行多个任务时在原生子代理菜单认出各自的工作；
斜杠命令发起的运行自动取任务首行（单行、最多 80 字符，空则回退为 `ACP <label>`）作为标题。
ACP 进度直接接入根会话原生 Session Panel 的活动列表（`sessionPanelActivities`）并在顶栏 Session island 显示进行中计数。
活动区为根会话直接委派的任务各显示一行活动项，默认收起，由原生 `ActivitySection` 统一处理状态图标、
实时计时、排序、悬停摘要卡与折叠控制。
行文本结合任务标题与已分配的智能体名字（或未命名重名时的调用 ID）区分并发任务，
点击展开内联详情抽屉（`conversation.session.panel.activity.item.content`）可查看精确状态、
原始任务、配置档、模型、当前工具、调用次数和耗时。
原始任务保留换行，不包含插件自动附加的委派约束。
任务结束后可在同一位置回看原文和最终状态，未记录原文的旧记录仍显示其他详情。
配置集中在插件行的一张 profile 表里，停用插件后工具、命令、provider 和进度视图一起移除。

### 二、交互式多轮 ACP 会话（Scheme B 原生界面）

当 `sessions` 不为 `false` 且宿主提供 `connection` 服务时，Host 挂载共享协议内核之上的会话管理器 `AcpSessionManager`（持
久化于 `acp_session` storage domain）与四个同源路由（`/api/acp-agents/sessions/{events,state,conversation,action}`）；
Client 在具备 `layout` 服务时注册主舞台视图（`main`，`key: 'acp-sessions'`）。
左上角的全局 ACP 入口始终可以打开主面板。中控台集中展示全部会话。
ACP 不再注册独立列表或占用右侧栏标签页。

- **共享协议与启动校验**：复用 `acp-core` 的 8 MiB 行上限 NDJSON 传输、分组 `configOptions` 解析、
  严格 `protocolVersion === 1` 校验、`-32000` 登录提示与 EOF 优先的进程收尾梯子。
- **实时 SSE 推送**：`/events` 经 Server-Sent Events 推送 `state`（50ms 流式分片合并）与状态/权限即时事件，
  辅以 `?sinceRevision=N` 条件拉取返回 `204`。
- **全局入口**。主面板入口与收起态快捷新建按钮独立于中控台的加载状态。
  面板入口（`sidebar.panellist`）使用 `IconAgentPresetOutlineRegular` 图标。
  左侧栏收起且交互式 ACP 会话可用时，经 `shell.overlay` 在左上方全局常驻展示「新建 ACP 对话」按钮（原生
  `IconNewChatOutlineRegular` 主图标叠加经径向透明镂空隔离的右下角 `IconAgentPresetOutlineRegular` 角标）：
  在 macOS Desktop 与窄屏抽屉中紧随原生收起态控件并排插入 `[data-shell-leading]`（位于 `dsh-collapsed-sidebar-status`
  状态胶囊之前），动态维护 `--dsh-frame-leading-clearance` 以避免遮挡标题栏；在 Windows 自定义标题栏
  （`[data-windows-titlebar]`）中置于原生收起态按钮及状态条之后并动态维护 `--dsh-windows-menu-start`；
  在 Web 56px 收起窄栏中等待展开态淡出结束后插入原生新建对话按钮下方（状态条与面板列表之前）；
  无论当前处于原生会话、插件页还是 ACP 面板，点击均直接切换至 ACP 主面板 Hero 准备页而不启动底层进程，
  展开侧栏、`sessions: false` 或停用插件时自动卸载按钮并恢复宿主 CSS 变量。
- **会话标签栏**。参考版本工作台，每个打开的会话占一个标签，按打开顺序单行排列。
  横向滚动时当前项自动可见，「＋」留在滚动区外。
  中控台和右上角历史菜单打开同一会话时复用已有标签。
  标签显示标题和状态，悬停可查看 agent 与工作目录。
  双击当前标签或经「更多」菜单触发 `InlineEditor` 原地重命名。
  顶栏保留 `--dsh-frame-leading-clearance` 与窗口拖拽区。
  点「＋」打开临时新建页。重复点击只聚焦现有草稿，按 `Esc` 或点「×」可返回此前的会话，发送首条消息后生成正式会话标签。
  关闭当前标签时优先选择右邻，其次左邻，全部关闭后显示准备页。
  关闭标签保留会话、草稿和后台任务。聚焦标签后用左右方向键切换，`Home`、`End` 跳到首尾，`Delete` 关闭。
  刷新后恢复已打开标签的顺序和所选会话。
- **原语复用与原生手势**。
  主舞台对齐 DSH 原生单栏对话骨架，同步读取 `localStorage['dsh.conversation.contentWidth']` 偏好以匹配内容列宽。
  顶栏切换菜单与更多菜单操作项均配齐原生状态圆点或语义图标；Hero 保留 `FishLogo` 与 `'conversation'` 原生标语/预览角标，
  工作区选择器复用 `workspace.picker` Factory 与 `useWorkspaces`（仅读取选中工作区的 `path` 作为 ACP `cwd`，
  不接入 DSH 工作区/会话生命周期），旁置带图标的 profile 选择器与显式「加载 ACP 客户端」按钮：
  默认仅在真正发出首条消息时才建立对话记录并启动 ACP 子进程；若用户在 Hero 主动点击该加载按钮，
  Host 按需拉起暂存（staged）ACP 客户端（不写入对话记录也不占用侧栏），按钮切换为刷新图标表示「关闭当前客户端」，
  Hero 输入栏随即展示该 agent 实时广告的权限/模式、模型与推理档位及附加配置项选择器，点击刷新图标、
  切换 profile 或切换工作区时关闭该暂存客户端，发出首条消息时直接复用该已配置好的实时进程建立对话；
  输入区对齐原生 `InputBar`、`PermissionSelect`、`ModelSelect`、`VoiceInput` 与 `ContextMeter`：模式选择器
  触发器与菜单项按模式语义匹配 `PermissionIcon*Regular` / `IconPlanOutlineRegular` / `IconShieldOutlineRegular`，
  `model` 与 `effort` 合并为单个原生风格按钮（`IconDataOutlineRegular` + 模型名 + caption 色推理档位，
  点开为带返回与超 4 项模型搜索的两级钻取菜单），当宿主已启用语音输入 Bundle（`remote.speech` 挂载）
  时在 Hero 与活跃对话输入栏右侧显示麦克风按钮并支持原位展开波形录音条、智能光标插入、
  草稿冲突手动插入保护及未就绪「去准备」跳转（未挂载语音服务时不渲染麦克风，不改动 Host），
  输入卡片下方在会话上报有效 `usage.used` 与 `usage.size` 时展示环形 `AcpContextMeter` 与点开用量详情；
  对话流复用 `'conversation'`/`'chat'`/`'common'` 原生词条、
  `conversation.chat.reasoning.content` Factory 与 `UserMessageBubble`、`MarkdownText`、
  `DisclosureRow`（含 `ReasoningRow` 流式摘要预览）、`ReadBlock`、`DiffBlock`、`diffTotals`、
  `TerminalBlock`、`CommandText`、`CodeBlock`、`FileTypeIcon`、`JsonTree`、`PathLabel`、
  `StateDot`、`Tag`、`TextShimmer`、`Tooltip`、`MenuSurface` 与 `Button` 等 DSH 原语，
  并经 `configForms.get('ui-chat')` 实时遵循 DSH 通用设置中的工作步骤展示偏好（`transcriptView` 简洁/标
  准/详细/完全展开及旧值 `normal`/`expanded` 兼容、Desktop `standard` 与非 Desktop Web `detailed` 默认、
  `collapseTiming` 回答结束后立即收起或下次发送时收起、`foldedReplies` 保留全部回复或仅最终回答）：
  整轮过程由 `TurnProcessBar`（耗时或中断状态；`verbose` 与停止/失败轮次保持展开不折叠）控制，
  二级分组按模式切换 `StepProcessGroup` 组头（`compact` 类别摘要、`standard` 附实时详情、
  `detailed` 运行中及延后收起轮次平铺而历史轮次分组、`verbose` 全程平铺无组头），已结算思考首行预览在 `compact` 下隐藏、
  其余模式保留，切换模式保留手动开合状态且仅在整轮实际收起时重置内部组与条目展开；工具行以图标、动词标题、
  截断摘要、内联 `+N -M` 与非零 `ExitCodeBadge` 呈现，`notice` 与 `error` 条目及只读横幅均配前置状态图标，
  每轮尾部提供悬停/末轮常显的 `MessageIconActions`（复制与时间戳）和点开展示精确 token、
  模型与费用的 `TurnUsagePanel`，运行中以每秒刷新的 `AcpRunningStatus` 显示耗时。
  最近计划（默认收起，对齐原生 `TodoPanel`）与运行期追问队列分别停靠在输入区上方（`AcpPlanDock`、`AcpQueueDock`）。
  运行中允许继续输入并入队追问（支持编辑、移除、空闲后立即发送，正常结束自动发出，主动停止保留队列不自动发出）；
  当 agent 在 `initialize` 响应的顶层 `_meta.steering.supported: true` 声明支持运行中插话时，
  进一步按能力开启基于 `_session/steering`（始终携带 `_meta.steering.idleBehavior: 'promptRequired'`）的原生插话发送：
  经 `configForms.get('ui-conversation')` 实时跟随 DSH 通用设置中的「繁忙时的发送行为」（`busyEnter`:
  `queue`/`steer`），运行中非空草稿支持 `Enter`/主按钮与 `Cmd/Ctrl+Enter` 在排队与插话之间互补切换，
  草稿为空且队列非空时展示原生 `placeholder.steerQueue` 提示并支持 `Cmd/Ctrl+Enter` 按 FIFO 顺序逐条插话发送队列，
  `AcpQueueDock` 运行中为每条队列项提供「插话发送」（`queue.steer`）按钮；存在待审批权限、正在启动或取消、
  或 agent 未在顶层声明 steering 能力时仅允许排队，不将中断伪装成无损插话。
  Host 按会话串行化插话请求：返回 `injected` 时先封口在途流式回复并追加 `kind: 'user', steered: true` 条目，
  前端在原 turn 时间线内以内联 `UserMessageBubble` 渲染插话消息并保持含中途插话的轮次始终展开不可折叠，
  整轮耗时与用量仍锚定开轮用户条目；返回 `promptRequired` 且原回合已收敛回 `idle`（或请
  求到达时已处于 `idle`）时由 Host 自动无缝回退为标准 `session/prompt`，
  原回合仍阻塞无法注入（如等待审批）则返回 HTTP `409` 并保留草稿/队列项与错误 `Toast`。
  停止按钮沿用原生主色圆底与圆角方块图标，已结算权限以折叠回执保留在对话流中；瞬时错误通过原生 `Toast` 气泡提示；
  按会话保留输入草稿，仅在发送被 Host 受理后清空。
- **诚实的 ACP 进程生命周期与无阻力续聊（`session/load`）**：将「持久对话」与「ACP 子进程」分层并诚实暴露实际执行方式，
  不替用户静默兜底：
  - **持久化能力与真实状态展示**：持久化 `canLoadSession`，在会话摘要与详情透传 `hasSession`、
    `canLoadSession` 与 `acpSessionId`；输入区底栏与「更多」菜单以轻量文字如实反映当前是「进程运行中」、
    「进程运行中 · 仅当前进程内保活」、「进程已休眠 · 发送时自动恢复」还是「进程已停止 · 不支持恢复上下文」；
    中控台状态点与顶栏 `StateDot` 只反映对话活动、待审批与错误状态，不用绿点表示空闲进程常驻内存。
  - **严格 `session/load`（不静默回退 `session/new`）与会话配置恢复**：
    恢复已有会话时若 agent 广告 `agentCapabilities.loadSession: true`，
    调用 `session/load` 恢复上下文并抑制加载期回放的历史通知，随后按「模型 → 推理档位 → 其它选项 → 权限/模式」
    顺序经 `session/set_config_option` 恢复该会话持久保存的 `configOptions`（确保权限模式与模型/档位在休眠、断开、
    进程退出或 DSH 重启后不无故回落为 agent 默认值；若 `session/load` 省略 `configOptions` 则保留已保存选项并尝试恢复；
    已移除的旧选项值记诊断跳过，仍广告且已下发的权限/配置若被 agent 静默回退则严格报错）；
    同时在收到运行期 `config_option_update` / `current_mode_update` 时即时持久化；
    若 agent 不支持 `loadSession` 或拒绝 `session/load`（`AcpRpcError`），
    直接向用户报错并保留输入框草稿，绝不静默回退 `session/new` 伪装成续聊，
    同时在界面提供「以此配置新建对话」（预填相同 profile 与工作区跳转到 Hero）出口。
  - **按需自动唤醒、按 profile 保活与分离收尾**：支持 `session/load` 的会话在离线/休眠后始终保留可编辑输入框，
    用户发送消息或修改配置时自动 `session/load` 唤醒；
    闲置超过该 profile 的有效空闲超时（优先取 `acp_settings` 中的按 profile `idleTimeoutMs` 覆写，
    其次取 `profile.idleTimeoutMs`，最后继承全局 `sessionIdleTimeoutMs`，默认 15 分钟，
    `0` 关闭该 profile 的自动休眠）后 Host 自动优雅回收子进程，不污染对话记录也不刷新 `updatedAt`；
    不支持 `session/load` 的会话不会自动休眠销毁上下文，仅在进程结束后诚实呈现只读提示与「以此配置新建对话」。
    profile 可显式设置 `teardownMode: 'detach'`（默认 `'kill'`）：当 stdio 子进程仅作为外部常驻守护进程的附着桥接器时，
    正常休眠、`disconnect` 或插件卸载 `dispose` 仅发送必要的取消通知、
    关闭 `stdin` 并在 `disposeEofGraceMs` 内等待桥接进程自行退出，
    不升级调用 `child.terminate()` 也不因外部守护进程组仍存活抛出 `AcpCleanupError`；
    而用户在界面二次点击「强制停止进程」（`cancel(id, true)`）及单次委派超时强退仍强制终止失控的桥接子进程。
  - **自主唤醒轮次（`kind: 'wake'`）**：支持外部常驻进程或同进程伴侣插件触发的自主回合，
    以向后兼容的 `kind: 'wake'` 条目（含 `source`、`summary`、可选 `trigger`、
    `endedAt` 与 `turnUsage`，保持 `acp_session` `version: 1` 无需迁移）锚定为独立轮次，
    既可由伴侣服务调用 `triggerWakePrompt` / `beginAutonomousTurn` 驱动，也可在已连接子进程处于 `idle` 时收
    到主动推送的流式内容/工具/权限或显式起止通知时自动建立（`source: 'acp:autonomous'`，
    经显式结束通知或静默收敛回 `idle`），避免将后台主动输出错挂到上一轮已结束的用户回合末尾。
    自主轮次运行期照常遵循 `sessionPermissionOf(profile)` 权限策略、
    支持点击停止中止及输入区 `AcpQueueDock` 追问入队与结束后自动发出；
    前端 `groupConversationTurns` 将 `kind: 'wake'` 独立成轮，
    由 `WakeTurnHeader` 以原生 `IconSparkleRegular` 与 `Tag` 渲染紧凑唤醒回合头（绝不伪装成蓝色 `UserMessageBubble`），
    并完整复用 `TurnProcessBar`、`StepProcessGroup`、工具视图与 `TurnUsagePanel`。
  - **交接时可核对的历史**。接手者要能按轮找到用户最新要求、插话、助手答复、工作依据和未完成项。
    后续回合复用工具编号或更新计划时，先前回合的结果应保留。
    后台触发保留来源和摘要，不充当用户原话。
    恢复沿用同一段上下文，全新开始后仍可查阅旧历史，但旧要求和计划不自动进入新的交接范围。
    交接只需已有的动作、结果和文件线索，不额外收集完整工具载荷。
    仅有路径、审批回执或回合结束信号时，不能据此认定文件已修改、用户再次授权或任务成功。
  - **选择交接细节**。用户可以从同一段历史中选择只看工作骨架、补充工具和文件依据，或按顺序核对更多过程。
    交接前能看清将带走的文字、哪些内容被省略或缩短，以及哪些结论缺少依据。
    原话摘录、工具统计和后台触发各有标识。
    预览和放弃交接都应保留原对话和未发送的草稿。
  - **在原生会话接手**。用户核对选中的轮次、来源与目标工作区后，明确确认才创建独立的 DSH 会话。
    每个选中的 ACP 回合对应一个原生回合。
    用户消息和助手答复保留各自角色，插话留在发生的回合。
    工具活动保留调用与结果的关联，后台唤醒、历史审批和待办标明来源。
    纯文本用于复制分享。来源更新或工作区不再匹配时，请用户重新核对。
    保留 ACP 原记录，原生会话可追溯到交接时的来源。
    新会话等待用户发出下一条消息，使用自己的模型、工具和权限。
    历史工具和审批只作为参考，不重跑、不转授权。
  - **非标准扩展通知透传与轻量伴侣服务契约（`@miorin/dsh-acp-agents/companion`）**：
    Host 在内存里按 `profileId` 向订阅观察者只读透传非 `session/update` 的 JSON-RPC 通知以及未被标准分支消费
    或附带 `_meta` 的 `session/update` 载荷（绝不写入 `acp_session` 持久记录，且隔离观察者同步/异步异常）；
    在具备 `connection` 的作用域内经 Cordis `scope.provide('acpSessions', ...)` 暴露可选 `acpSessions` 服
    务（会话只读查询与订阅、扩展帧订阅、`triggerWakePrompt` 及外部流式自治回合受控桥接，
    并在 `running`/`starting` 或 `turnId` 失配时严格拒绝并发写入），在 Client `layout` 作用域内经
    `scope.provide('acpActiveSession', ...)` 暴露引用稳定的 `acpActiveSession` 快照服务（在 `mainRefs` `0 ↔ 1`、
    会话切换及 Hero profile/工作区变更时同步通知，插件停用时随 Cordis 作用域自动卸载）。
  - **创建即进页、两段式停止与跨会话隔离**：`create` 要求非空首条消息，
    校验后立即建立记录（写入首条用户消息与自动标题）并返回 `id`，后台拉起进程，前端立刻切入对话页且启动期间可随时取消；
    运行中首次点击停止发 `session/cancel`（不往聊天流写永久 `cancelling` notice），
    若 agent 挂死未收敛可二次点击「强制停止进程」直接终止子进程；菜单以「断开进程」（`disconnect`，不污染记录、
    不改变侧栏排序）替代易混淆的「关闭」；`busy`/`sending` 按会话隔离，Hero 所选工作区与 Agent 随 Store 保持，
    追问队列监听全量 `state` 变更，切走会话或切回原生 DSH 面板后仍能在本轮结束时自动发出。
- **中控台会话导航**。中控台统一统计各来源的条目，宽栏和窄轨共用同一个总数。
  运行、启动、取消和人工审批与其他同级事项一起排序。
  空闲和休眠会话作为普通信息条目计入总数，按最近更新时间排序，保留标题、profile 与运行态，不触发自动展开。
  主面板打开的会话高亮显示。点击会话进入主面板。
  右键、`Shift+F10` 或菜单键打开原生菜单，显示工作目录与运行态，支持重命名、以此配置新建、唤醒或断开进程、确认删除。
  菜单与宿主全局 `contextMenus` 互斥。
- **中控台与权限审批**。需要人工审批时，每条请求单独计入待办，同一会话暂时隐藏运行项。
  点击警告色的「ACP 审批」可原地审阅，右键菜单还可直接打开来源会话。
  输入框下方露出的窗沿显示第一项和队列计数。点击后向上展开，操作按钮随面板排版，避开窗沿。
  两处共用面板，保留命令、差异、原始详情和 agent 提供的全部选项。
  从中控台打开且仅有一次性允许与拒绝时，独立操作栏把拒绝放在靠近触发点的一侧。
  其他组合随面板换行排布。Esc 和外部点击只关闭面板。
  停用中控台或注册失败时恢复输入区上方的审批卡和原快捷键。
- **逐条权限策略**：交互式会话默认遵循 `profile.sessionPermission ?? 'ask'`（可在 `ask`、`allow`、
  `reject` 间按 profile 配置）；每次权限请求只允许单一最终答复，取消、断开或退出时未决请求统一以 `cancelled` 结案。

### 三、插件详情页图形化运行时设置（`plugins.bundle.config`）

插件在详情页（`plugins.bundle.config`，
`view === 'page'`）提供基于 `@miorin/dsh-plugin-knobs-ui` 的图形化运行时设置面板。

列表开合由中控台统一管理。ACP 不再读写独立列表的展开偏好。

宿主覆写项持久化于独立 storage domain `acp_settings`（`layout: 'single'`，键 `'overrides'`），
经同源鉴权路由 `GET`/`POST /api/acp-agents/settings` 读写并即时在内存热生效，无需重启宿主或强杀运行中的 ACP 子进程。

- **可在线调整的运行时开关与策略**：交互式多轮会话总开关（`sessions`，
  即使 `cordis.patch.yml` 初始设为 `sessions: false` 也可在详情页重新开启；
  关闭后 `/api/acp-agents/sessions/*` 立即返回 `404`、关闭在途 SSE 连接并休眠空闲进程，
  不中断运行中轮次）、收起态快捷新建按钮显隐（`collapsedNewButton`，
  `sessions` 关闭时联动禁用）、可恢复会话空闲休眠时长（分钟输入 `0`–`1440`，`0` 关闭，
  支持一键恢复基线）以及每个已配置 profile 的单次委派权限策略（`permission`: `reject`/`allow`，
  即时作用于下一次委派）、交互式会话权限策略（`sessionPermission`: `ask`/`allow`/`reject`，
  即时作用于运行中及新建的交互式会话权限请求）与按 profile 的空闲休眠分钟数覆写（`idleTimeoutMs`:
  `0`–`1440` 分钟，支持设为 `0` 常驻或重置为继承全局/基线值并实时重排活跃会话定时器），并提供一键恢复默认覆写。
- **配置分工边界**：外部 CLI 启动命令、参数、环境变量、
  默认模型/档位与 `sessionOptions` 仍以 `cordis.patch.yml` 为基线定义，避免在详情页复制复杂多行 YAML 编辑器；
  非法或越界设置提交按原子性拒绝（HTTP `400`）且不污染已保存状态。

### 共有边界与限制

- 单次委派（`ask_acp` / `/acp-<profile>` / 直接调用 `acp:<profile>`）与交互式多轮 ACP 会
  话单轮执行默认均不设最长时间限制，任务运行至完成、出错或由调用方/用户主动取消为止。
  用户仍可按需通过 `timeoutMs`、`profile.timeoutMs`、
  `sessionTimeoutMs` 或 `ask_acp` 参数 `timeoutMs` 显式设置任意正整数毫秒时限（不再设 24 小时上限）；
  省略或设为 `0` 表示不限时（`0` 可覆盖并关闭继承的时限）。
  启动/配置握手超时（60 秒）与交互式会话空闲自动休眠（`sessionIdleTimeoutMs`，默认 15 分钟，`0` 关闭）保持不变。
- 一次性委派（`ask_acp` / `/acp-<profile>`）本身不支持追问、续接或同一子 agent 的多次任务。
- 三家适配器的权限模式交给各自的会话配置项：Claude 与 Antigravity 默认 `auto`，Codex 默认 `agent`（保留沙箱）。
- 默认后台委派：工具返回 `started` 与子 agent 名字，答案晚到；`wait: true` 才同步返回。
  斜杠命令始终走后台委派，不产生模型消息，也不接受 `model`、`effort`、`wait`、`cwd` 参数或附件。
- 递归由 `maxDepth` 限制，按调用方真实的委派深度判断，`0` 完全禁止（同时跳过工具与命令注册）。
  嵌套会话中的斜杠命令在执行时同样按当前深度校验 `maxDepth`。
- Web 界面的所有者可从输入框发起委派。
  Web 入口启用时，宿主命令目录不重复公布这些命令，仅依赖该目录的其他客户端无法在同一宿主上调用它们。
  没有 Web 入口时，有命令服务的宿主提供原有的目录和回执。
  两种入口都不影响 provider 与 `ask_acp` 工具。
- 斜杠命令文案随 DSH 界面语言切换，且不新增全局配置项。
- 启动 notice 不唤醒空闲的父 agent；父会话取消或销毁可能丢弃尚未被请求步领取的 notice。
- 父会话收到最终 assistant 文本。
  界面仅显示原始委派任务和进度字段；子 agent 的工具参数、输出、计划、思考和 usage 保留在子 agent 内。
- 权限只有 `allow` 与 `reject` 两种固定策略，没有人工审批；两者都不是沙箱。
- 每条委派任务末尾自动附加两条约束：工作区内的 git 与构建命令不要请求绕过沙箱；权限请求被拒后继续完成可做的部分，
  并以文字报告说明被拒内容和剩余工作。
- 子 agent 以空文本结束且期间有权限请求被拒时，结果带含被拒次数的 `diagnostic`，避免静默完成。
- 模型与 effort 只在 agent 广告 ACP 配置项时可选；不进入 DSH 全局模型选择器。
- 不改变 DSH 本体，不引入 LLM 路由，不把 ACP agent 伪装成模型。

## 成功标准

| 场景 | 可观察结果 |
| --- | --- |
| 配置两个厂商并各委派一次 | 工具返回各自最终文本，provider 名分别为 `acp:<profile>` |
| 运行时选模型 | `session/new` 后按 `category: model` 找到选项，`set_config_option` 成功，prompt 使用新模型 |
| 运行时选 effort | 按 `category: thought_level` 或显式 id 找到选项并设置；没有该选项时在 prompt 前失败并说明 |
| 同时选择模型、effort 和其他 `sessionOptions` | 专用字段优先于同 id 的普通选项。通过 `sessionOptions` 选模型时，按新模型公布的档位校验 `effort`。发送 prompt 前逐项核对最新配置，并指出失效的选项 |
| 同一会话在 prompt 前后都有助手文本 | 只收集请求发出后、成功或错误回执前的文本。本地取消时保留截至取消时的文本 |
| 工具调用前后都有助手文本，且没有 `messageId` | 首次看到某个工具调用时划分消息，即使先收到状态更新。最后一条非空助手文本独享输出额度。同一工具的后续更新可以穿插在答案分片之间 |
| 请求不存在的模型 | 返回该 agent 实际提供的值列表，不静默使用默认模型 |
| 子 agent 要求权限 | 按 `reject`/`allow` 固定策略回答。取消时，在宽限内给在途请求回 `cancelled`，再关闭 stdin。被拒后若子 agent 以空文本结束，结果带被拒次数与工具调用数的诊断 |
| 子 agent 拒权后静默结束 | 委派任务末尾带有「不请求绕过沙箱、被拒后写报告」的约束；仍以空文本结束时，父会话拿到含 `permission request(s) denied` 的诊断而不是无信息的空完成 |
| 同一父会话并发委派两个同名任务 | 顶部多智能体菜单中的卡片以各自分配的名字区分。展开一张只显示那次委派的详情，状态更新时仍保持展开；输入区没有 ACP 进度行 |
| 子 agent 使用工具 | 显示已协商模型与最近仍在执行的工具。工具结束即清除或回到另一项并行工具 |
| 任务结束或启动失败 | 耗时固定，状态区分完成、取消、超时、拒绝、token 上限和错误。刷新后可回看最近终态，包含插件重载时仍在途的任务。空闲会话首次读取历史遇到暂时故障时自动重试，成功读到空列表或仅含终态的历史后停止轮询 |
| ACP 文本包含 Unicode 分隔符 | LF 分隔线路上的 JSON 消息；原始及转义 U+2028/U+2029、跨块 UTF-8 字符完整传达 |
| 后台委派 | 立即返回 `started` 与子 agent 名字。prompt 结束（若显式配置时限则在时限内）、进程在宽限内或升级终止后退出时，父会话通知和活动历史反映同一份 prompt 结果 |
| 最终答案超出 `maxOutputChars` | 按 Unicode 码点保留前缀并注明省略数量。跨分片的代理对组成一个码点 |
| 同步委派 | `wait: true` 时工具等待子进程清理完成，然后直接返回最终文本，不发完成通知 |
| 同步委派已取得答案，仍在等待进程退出 | 收尾期间先超时则报告时限，先由调用方取消则抛 `AbortError`。两种错误都附上已收到的答案 |
| 直接调用已注册的 provider | 默认不设执行时限；显式配置 `timeoutMs` 时握手和 prompt 共用同一份预算，优先取 profile 值，缺省时取插件默认值（`0` 表示关闭继承时限） |
| 后台 prompt 超时 | 显式配置时限到期后，父会话收到 `aborted` 通知，含超时原因、实际时限和已产生的文本 |
| 递归上限 | 深度达 `maxDepth` 的调用方看不到该工具，直接调用也被拒绝 |
| 取消长任务 | 先发 `session/cancel`，关闭 stdin 等子进程自行退出，超过 EOF 宽限再逐级终止；结果为 `aborted`，不留进程 |
| 子进程忽略 stdin 关闭 | EOF 宽限后升级终止，`waitForExit` 等到进程范围静默 |
| prompt 结束后无法确认托管进程全部退出 | 同步调用报错，后台完成通知的状态为 `error`。两者保留清理原因、已有的 prompt 诊断和答案 |
| 未登录或命令不存在 | 返回可操作的失败信息，父会话仍可继续使用其他工具 |
| 启动失败且回滚无法确认进程退出 | 调用方同时收到启动原因和安全的清理诊断。超时保留实际时限，调用方取消保留 `AbortError` |
| 在输入框执行 `/acp-<profile> <任务>` | 以 `delivery: 'parent'` 启动 `acp:<profile>` 并附带委派约束；回执含 profile 名、子 agent 名字和完成通知提示，不产生模型消息；父会话在下一次请求前获得含命令、profile、子 agent 名和任务的 notice（不唤醒空闲模型）；多智能体菜单展示对应的 ACP 活动卡片，标题取任务首行且不超过 80 字符 |
| Web 输入 `/委派`、`/codex` 或 `/acp-codex` | 三种搜索都能找到「委派给 Codex」，每个目标只有一行。八语切换时图标、命令名和用户命名保持不变，标题、说明和新输入提示随语言更新 |
| 命令注册冲突（如已有同名 `/acp-<profile>`） | 跳过已知的同名宿主命令，其余 profile、工具和 provider 正常可用。独立宿主注册失败时记录警告 |
| 斜杠命令收到空输入、附件、无效选项、超深度调用或启动失败 | 用当前语言说明原因，Web 保留草稿供修改。已停用的委派或失效的命令标记不能把任务误送给聊天模型 |
| `/events` 订阅、流式输出与 `deleted` 事件 | 初始即推 `state` 与当前对话；`agent_message_chunk` 50ms 合并推送，权限/状态变化即时推送；删除或过期对话清空前端选中态 |
| 历史 ACP 会话休眠、按需唤醒与严格 `session/load` | 支持 `session/load` 的会话空闲超时后静默休眠（不刷新 `updatedAt`、不写 notice），界面保持可输入并标注休眠态，发送消息、手动唤醒或改其它配置时自动 `session/load` 唤醒、抑制回放重复并按序恢复该会话保存的模型、推理档位与权限模式（`session/load` 返回默认值、回放旧模式或省略 `configOptions` 均不回落默认；已下架旧选项跳过并记诊断；被 agent 静默回退则报错且不留孤立用户消息）；若 `session/load` 被拒或 agent 不支持 `loadSession`，严格报错不静默回退 `session/new`，保留草稿并提供「以此配置新建对话」；不支持 `loadSession` 的会话不被自动休眠，离线后诚实展示只读说明 |
| 中控台 ACP 会话菜单 | 右键或键盘打开菜单时关闭宿主已有菜单，同一位置重复右键可关闭菜单。改名须非空，删除须确认，目录更新顺序不会改变操作目标，目标消失后菜单关闭。 |
| 收起态快捷新建按钮 | 左侧栏收起且交互式 ACP 会话启用时，在 macOS Desktop / 窄屏抽屉（`[data-shell-leading]`，位于 `dsh-collapsed-sidebar-status` 之前并更新 `--dsh-frame-leading-clearance`）、Windows 标题栏（更新 `--dsh-windows-menu-start`）与 Web 56px 窄栏（等待淡出后置于原生新建按钮下方）全局展示带右下角 Agent 角标的新建对话图标按钮；在任意主面板点击均清回 ACP Hero 准备页并切换至 `acp-sessions` 面板而不启动子进程；展开侧栏、抽屉打开（`inert`）、`sessions: false`（HTTP 404）或停用插件后卸载按钮并恢复宿主 CSS 变量 |
| 创建首轮对话、两段式停止与跨会话隔离 | 所有「新建对话」操作仅切回 Hero 而不启动 ACP 进程，标签栏保留「＋」，右上角历史菜单仅展示已有会话，缺失或空白 `initialPrompt` 的 `create` 请求被拒绝且不留记录；Hero 发送首条消息后立即返回并切入对话页（含首条消息、标题与可取消启动）；运行期首次点停止发 `session/cancel`，未收敛时可二次点击强制停止进程；A 会话发送/启动不锁死 B 会话；Hero 所选工作区与 Agent 切走再返回不重置；追问队列在切换会话或面板后仍随 `state` 结束事件自动发出；空闲会话保持中性状态点 |
| 在 Hero 显式预加载 ACP 客户端并配置模型与权限 | 点击 ACP 配置旁边的「加载 ACP 客户端」按钮后拉起暂存进程（不产生空白对话记录），按钮切换为刷新图标（「关闭当前客户端」），Hero 输入栏出现该 agent 广告的权限/模式、合并模型+推理档位及附加配置选择器并可通过 `stage_config` 实时切换；点击刷新图标、切换 profile 或切换工作区自动关闭暂存客户端并隐藏选择器；在已加载态发送首条消息通过 `stagedId` 直接复用该进程且保留所选配置，不再重复启动子进程；过期的 `stagedId` 被严格拒绝不静默回退默认配置 |
| 在 ACP 工作区选择器明确选中一项，再刷新并打开新建会话 | 从当前原生工作区列表按记住的 ID 恢复选中项和路径。列表尚未确定时不启动，选中项已移除时回到 ACP 默认目录。「以此配置新建对话」只在当前页面预填，不覆盖记忆，也不改变原生会话的选择。 |
| 交互式权限请求（`ask`/`allow`/`reject`） | `ask` 下两处入口按来源会话和请求标识提交，重复点击只发送一次，撤回后失效，失败可重试。独立使用时保留原审批卡和非编辑焦点下的 `Enter` 放行与 `Escape` 拒绝。已结算请求在对话流显示可展开回执。`allow`/`reject` 按策略自动选择 `allow_once`/`reject_once`，取消或关闭时挂起请求结算为 `cancelled`。 |
| 多轮复杂过程、会话细节偏好、用量与列宽设置 | 实时遵循 DSH `ui-chat` 会话细节设置（`transcriptView`: `compact`/`standard`/`detailed`/`verbose` 及旧值 `normal`/`expanded`，Desktop 默认 `standard`、Web 默认 `detailed`；`collapseTiming`: `completion`/`next-input`；`foldedReplies`: `all`/`final`）：`compact`/`standard`/`detailed` 在 `TurnProcessBar` 下支持整轮收起（`next-input` 保持最新已完成轮次展开至下次输入），`verbose` 始终平铺展开且不可收起；`StepProcessGroup` 组头显隐、实时详情与已结算推理首行预览随模式切换并保留手动展开状态；工具行展示内联 diff 统计与非零 `ExitCodeBadge`，轮末显示复制、时间与 `TurnUsagePanel`；同步遵循原生 `dsh.conversation.contentWidth` 列宽设置 |
| 运行中继续输入追问、插话发送与停止 | 运行期按 `Enter` 或点击入队按钮将追问收入 `AcpQueueDock`（支持原地编辑、移除与空闲后立即发送）；正常 `running -> idle` 自动发出队首，点击停止或取消时保留队列且不自动发出，发送失败回滚队首并弹 `Toast`。当 agent 在 `initialize` 顶层声明 `_meta.steering.supported: true` 时（不误读 `agentCapabilities._meta`），运行中按 `ui-conversation.busyEnter` 与 `Cmd/Ctrl+Enter` 互补切换排队/插话，空草稿 `Cmd/Ctrl+Enter` 与队列项插话按钮可经 `_session/steering`（带 `idleBehavior: 'promptRequired'`）直接注入当前轮；成功注入封口前序流式回复、内联渲染插话气泡且该轮不可折叠，竞态收敛回 `idle` 自动回退标准 `session/prompt`，阻塞拒绝返回 `409` 并保留草稿/队列项与 `Toast` |
| 交互式输入草稿遇到发送失败 | 保留当前对话输入框文本并弹出原生 `Toast` 错误提示（不因后台列表刷新而提前消失）；切走再切回同一对话仍保留原草稿 |
| 合并模型与推理档位选择及上下文占用环 | 输入栏以单个带 `IconDataOutlineRegular` 的按钮呈现当前模型与 caption 推理档位，点开支持两级钻取与超 4 项模型搜索；`usage.used` 与 `usage.size` 有效时在卡片下方展示环形百分比 `AcpContextMeter` 并可点开精确用量与费用详情 |
| 交互式输入栏语音输入（可选 `remote.speech`） | 未挂载 `remote.speech` 时不渲染麦克风。已挂载时在 Hero 与活跃对话输入栏提供麦克风按钮，未就绪可跳转语音 Bundle 详情页。语音控件只在输入卡片内的工具行原位展开，切换时输入框位置保持稳定。已有对话的底栏在请求麦克风、录音、转写和等待确认期间持续显示进程状态，并按会话上报的有效数据更新上下文占用环。转写完成后草稿未变则按智能空格规则直接插入光标处，草稿被编辑则转为手动点击「插入」防覆盖，转写瞬时失败保留内存录音支持一键重试 |
| 新建页与已有会话的口述整理 | 自动插入或手动确认后，麦克风旁按本次听写结果提供润色、失败重试、撤销和重做。仅替换本次插入的片段，光标跟随片段末尾。需核对的变化在撤销箭头上显示角标，缺少完整原文时可点警告图标对照片段。编辑、发送、重新录音、切换会话或离开页面后，旧操作消失，迟到的润色结果不改写草稿。发送失败保留待插入的转写和可重试的录音。 |
| 停用插件 | `ask_acp`、斜杠命令、所有 provider、主面板/侧栏注册与注入样式一并移除；DSH 原有工具不受影响 |
| 中控台与全局 ACP 入口 | 任意加载顺序下只有一份会话目录。ACP 与其他来源共用总数，标题栏无 ACP 专属控件。左上角入口始终可用。 |
| 会话标签 | 同一会话只打开一个标签。切换保留草稿和阅读位置，关闭当前项选右邻再选左邻，关闭最后一项不删除记录，后台响应不强制切换当前标签。 |
| 插件详情页图形化运行时设置 | 在插件详情页调整交互式会话开关、收起态快捷按钮、全局与按 profile 的空闲休眠分钟数与各 profile 委派/交互权限，保存至 `acp_settings` 并立即热生效（关闭会话后 `/api/acp-agents/sessions/*` 返回 `404` 且 `/api/acp-agents/settings` 仍返回 `200`）；非法值原子拒绝返回 `400`；一键恢复默认清除所有覆写并回到 `cordis.patch.yml` 基线 |
| 按 profile 保活与 `detach` 收尾 | A profile 设 `idleTimeoutMs: 0`（基线或详情页覆写）时保持常驻不休眠，同进程内未覆写的 B profile 仍按全局超时休眠；`teardownMode: 'detach'` 在正常休眠、`disconnect` 与 `dispose` 时仅关闭 `stdin` 等待桥接退出而不调 `child.terminate()`、不抛 `AcpCleanupError`，而强制停止 `cancel(id, true)` 与单次委派超时仍升级终止失控桥接子进程 |
| 自主唤醒轮次（`kind: 'wake'`） | 经 `acpSessions` 发起 `triggerWakePrompt`/流式自治回合，或长连子进程在 `idle` 主动推送输出时，自动写入 `kind: 'wake'` 独立轮次并遵循权限审批、停止按钮与 `AcpQueueDock` 追问自动发出；前端渲染紧凑唤醒头而非 `UserMessageBubble`，`acp_session` 维持 `version: 1` 向后兼容 |
| 非标准扩展帧透传与 Host/Client 伴侣服务 | 非 `session/update` 通知及未消费或带 `_meta` 的 `session/update` 仅在内存按 `profileId` 派发给观察者且隔离异常、不写盘；`acpSessions` 拒绝 `running`/`starting` 并发注入并校验 `turnId`；`acpActiveSession` 在 `acp-sessions` 面板挂载/卸载、会话切换与 Hero 上下文变更时零轮询同步快照，停用插件时随作用域清理 |
| 多轮工作交接 | 重新打开历史后，用户修正仍在原轮次，能区分自主唤醒、取消、错误和中断。缺少答复或文本被截断时，接手者能辨认信息缺口，仍可从最近计划和失败记录找到下一步。 |
| 选择交接细节 | 用户能比较同一时点的不同详细程度，复制内容与所选预览一致。关闭预览不发送消息、不创建会话、不回答待审批请求。 |
| 确认交接后重启 DSH | 选中三轮就能在目标工作区打开三轮原生历史，重启后从第四轮继续。模型能按原来的角色读到要求、答复和工具结果。历史命令不自动执行，新的工具请求由目标会话独立判断。 |

## 不在范围内

- 对 `ask_acp` / `/acp-<profile>` 单次委派开放人工审批或在父会话重放子 agent 的工具输入输
  出（该能力由交互式 ACP 会话面板提供）。
- 在 DSH 全局模型选择器中展示 ACP 模型。
- 为子进程提供操作系统沙箱。
- 将多会话内部 token 计费接入 DSH 主账户计费（仅透传 agent 上报的 `usage_update` 只读指标）。
- 为斜杠命令增加内联 `model`/`effort`/`wait`/`cwd` 参数、附件透传或切换当前会话 agent。
