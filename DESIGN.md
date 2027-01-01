# 产品设计

本文定义预期体验与验收标准。实现说明和已执行的验证从[项目文档索引](docs/README.md)查阅。

## 产品愿景

**会话是用户长期拥有的工作记录。每段交互式 ACP 对话从建立起就是一条真正的 DSH 原生会话，由用户决定当前由谁执行，以及何时让其他模型或新对话接手。**

昨天和 Codex 排查故障，今天从工作区点开原来的会话，就能读到当时的提问、失败的工具和后来补充的要求。
只想查一句话时，无需启动外部 agent；即便 ACP 插件暂时停用，已落盘的对话历史与来源标记依然可以直接查阅。
想继续时，如果外部 agent 支持会话恢复，用户可以唤醒它接着工作；也可以原位解除 ACP 托管，
让 DSH 直接在这条原生会话上接手完整上下文，无需搬运历史或切换入口。

既然对话从首条消息起就落入原生会话，界面也和查看归档会话一样直接复用 DSH 的整套原生会话视图。
消息排版、步骤折叠、轮次导航、本地文件右栏预览、图片展示、右键菜单、全文搜索、
置顶和归档都随 DSH 一起演进，不再逐个拼装原生基础组件去长期维护第二套聊天界面。
ACP 插件专注于协议转换、厂商能力协商、权限审批、受管进程生命周期，
以及在原生「新会话」Hero 与 ACP 托管会话内按需嵌入控制项；解除托管后，同一原生输入区直接恢复为 DSH 执行模式。

持久会话归入工作区侧栏，中控台只显示仍在运行的 ACP 进程。
用户可以从中控台回到正在处理或等待审批的对话；进程休眠或退出后，进程行随之移除，对话历史继续留在所属工作区，
积累再多会话也不会挤占中控台。

为了流式写入原生会话而不迫使用户在开聊前预先指定详细程度，实时记录与上下文提炼拆分为两项独立能力。
ACP 对话在运行期始终写入最完整的结构化原生事件，日常阅读时的详略收起直接沿用 DSH 原生的工作步骤展示偏好。
当对话变长、用户希望舍弃冗长的工具输出并按骨架或摘要开启下一阶段工作时，
交由独立的会话结构化提取插件完成从 DSH 会话到 DSH 会话的转换或上下文压缩。
这种拆分让用户在开始对话时无需猜测后续取舍，也让同一套确定性的结构化提炼能力同时服务于 ACP 会话和所有普通 DSH 会话。

## 要解决的问题

交互式对话往往跨越多次进程启动。如果早早只留下摘要，之后就无法核对被省去的工作依据；
如果每次改变主意或切换到 DSH 都要另建会话并搬运历史，用户又得分辨哪一份才是最新进度。
因此，DSH 原生 `SessionStore` V4 事件从首条消息起就是这段对话的唯一事实来源，
「由 DSH 接管」原位切换执行归属，保留完整历史。
之后如需分叉或提炼上下文，直接复用 DSH 原生会话分叉和独立的会话提取插件。

DSH 已有官方 ACP 子代理后端，但它一次只能启动一个固定命令，使用该 agent 的默认模型，
且标准委派工具不能把模型或 effort 传给 ACP provider。
用户需要同时接入多个厂商的 agent，并在每次委派时选择模型与推理档位，而不是为每个组合维护一套工具。
官方后端在进程收尾和递归上限上更完整，本插件按同样形状实现这两点，并保留后台委派。

## 目标体验与边界

插件用同一套 ACP v1 协议内核支持**单次子代理委派**与**交互式多轮 ACP 会话**。
单次委派的任务历史留在父会话的活动区，不另建一条交互式会话。

### 一、单次子代理委派（`ask_acp`）

`ask_acp` 由独立开关 `delegation` 控制，默认关闭。
用户可在 `cordis.patch.yml` 设置 `delegation: true`，或在插件详情页的「单次委派（`ask_acp`）」开关中随时开启或关闭。
关闭后立即对模型隐藏该工具，同时保留已注册的 `acp:<id>` provider，不中断已启动的后台委派和待处理的审批。

一个 `ask_acp` 工具覆盖所有配置的厂商。调用方选择 `profile`，并可选择 `model` 与 `effort`；
插件启动对应 profile 的子进程，建 ACP 会话，应用模型与 effort，执行一次任务。
默认调用立即返回子 agent 名字，答案在子 agent 结束时以完成通知回到父会话；固定权限策略下传 `wait: true` 时工具保持打开，
直接返回最终文本。

选择「询问」后，单次委派始终在后台运行。需要权限时，活动区显示「等待主智能体审批」，
发起委派的主智能体收到带编号的通知，可先核实情况、继续其他工作或直接询问用户，再跨回合答复。
主智能体可列出自己的未决请求，按编号拒绝或仅放行一次。
没有唯一的一次性放行选项时不授权。同一请求只能答复一次。
请求撤回、运行结束、超时或插件停用后编号失效。等待时间计入已设置的委派时限。
工具简述只说明谁在等待以及可延后答复，具体答复方式随请求送达，最后一项结清后撤下答复工具。

主智能体可为每次委派提供简短标题，以便用户在原生子代理菜单中辨认并发任务。
ACP 进度直接接入根会话原生 Session Panel 的活动列表（`sessionPanelActivities`）并在顶栏 Session island 显示进行中计数。
活动区为根会话直接委派的任务各显示一行活动项，默认收起，由原生 `ActivitySection` 统一处理状态图标、
实时计时、排序、悬停摘要卡与折叠控制。
行文本结合任务标题与已分配的智能体名字（或未命名重名时的调用 ID）区分并发任务，
点击展开内联详情抽屉（`conversation.session.panel.activity.item.content`）可查看精确状态、
原始任务、配置档、模型、当前工具、调用次数和耗时。
原始任务保留换行，不包含插件自动附加的委派约束。
任务结束后可在同一位置回看原文和最终状态，未记录原文的旧记录仍显示其他详情。
配置集中在插件行的一张 profile 表里，停用插件后工具、provider 和进度视图一起移除。

### 二、交互式多轮 ACP 会话

#### 一段对话的生命周期

用户打开的是一段工作记录。进程可以反复启动和退出，执行者只在用户明确交接时改变。
本地会话编号始终指向这段记录。厂商编号用来恢复外部上下文，不能决定用户打开哪个标签。

| 阶段 | 从哪里读 | 下一条消息交给谁 |
| --- | --- | --- |
| ACP 工作或休眠 | 直接读 DSH 原生会话（`session-<uuid>`），断开时仍可查阅 | 原位嵌入原生 `InputBar`（经 `conversation.input.*`、`conversation.hero.frame` 与 `ctx.conversation` 路由包装）并由宿主 `agent/pre-step` 托管给原 ACP 配置档；仅在无中控台的待审批或未收起提问期间临时接管 `conversation.composer` |
| DSH 已接管（`released: true`） | 同一条原生会话，顶栏保留来源徽标与接管提示气泡 | 预检默认预设健康度后解除托管、调用 `resolveAgent(sessionId)` 并记录已组合预设，原位恢复原生输入区由 DSH 续聊 |

首条消息受理时若传入空白原生会话编号（且 `foldLastTurn === 0`、无未闭合回合），
插件先继承该空白会话所属工作区与有效工作目录（含经 `workingDirectory` 解析的 Git Worktree 检出路径）：
若该空白会话无存活 `Agent`（`agents.get(id) === undefined`），则原位接管并复用同一 `sessionId`；
若已由存活的原生 `Agent` 持有，则新建 ACP 归属的原生 V4 `Session` 并平滑切至 `main.conversation`，
使原 `0` 回合空白会话保持干净可复用，并确保日后「由 DSH 接管」激活全新的原生 `Agent`（正确停留在 `lastTurn === N`，
避免因旧 `Agent` 缓存 `phase.lastTurn === 0` 写入重复 `turn: 1`）。
未传入 `sessionId` 时同样建立真正的 DSH 原生会话，流式写入无损且符合 V4 约束的结构化事件。
`NativeSessionBridge` 通过 `ctx.agents.create` / `ctx.agents.resume` 挂载 ACP 归属的 `AgentHandle`（绑定
至 `ctx[Symbol.for('cordis.root')]`，确保插件重载时先结清进行中的回合再调用 `AgentHandle.dispose()`）。
这样在 ACP 托管期间，`ctx.agents.get(sessionId)` 始终指向存活 `Agent`，
Typert 的 `session` / `agent` 查找（`forgePanel`、`worktreeUi`、
`@` 文件引用、原生重命名等）不会因写锁占用报 `session/writer-held`；
在「由 DSH 接管」时则先处置该 `AgentHandle` 再调用 `sessionController.resolveAgent(sessionId)`，
使 DSH 以 `lastTurn === N` 启动全新的 `ReactLoopAgent`。
同时保持 `meta.agentPreset` 与预设挂载为空，确保 `agentPresetSelectable` 在 ACP 回合期间维持可用。
`workspace.attachSession` 负责将该会话挂载到对应工作区。
插件 `acp_session` v2 存储域将轻量绑定元数据（`profileId`、`acpSessionId`、`configOptions`、`usage`、`plan`、
`released`、最后一次实际使用的模型组合与尚未解决的配置冲突等）、配置偏好、已观测模型目录与待发追问分表保存。
聊天记录只写入原生会话。原生会话列表直接复用 DSH 侧栏，中控台仅展示活跃 ACP 子进程与待审批请求。
解除托管后同一位置原位恢复为 DSH 原生输入区，历史零拷贝交接；
长会话的结构化提取与压缩拆分到独立的 DSH 会话转换插件中演进。

**保留事实与来源。** 每个 ACP 回合实时对应一个原生 V4 回合，用户与助手保留各自角色，运行中插话留在原回合的原位置，
工具调用与结果通过工具批次屏障维持严格配对，避免后续回合复用工具编号或并发子工具提前返回破坏 V4/消息协议不变量。
后台唤醒以原生 V4 `user/message`（携带 `source.acpWake`）标明来源与摘要，与用户发言清楚区分。
`resource`、`resource_link` 与媒体类 `ContentBlock` 由 `contentBlockText` 投影为可读文本而非静默丢弃；
历史审批与待办仅作参考，工具不重跑，授权不继承。

#### 归档与恢复

用户从 DSH 侧栏归档对话。插件停止本地 ACP 进程，释放自己持有的原生会话写句柄，保留原生历史、远端会话编号和已知能力。
若归档中止了正在运行的回合或尚未完成的唤醒，排队追问保持暂停，不能自动唤醒已归档的对话。
停止与归档通知（`workspace/session-stop`、`workspace/session-archived`）均不触发 `session/delete`。
插件不提供独立的 ACP 对话删除入口或 `delete` 动作。

取消归档后可直接查阅本地历史，不会自动启动外部智能体。
下一次发送消息、唤醒进程或修改会话配置时，插件用原编号请求 `session/resume` 或 `session/load`，恢复成功后才继续。
如果旧记录缺少有效编号、上下文仅在已退出的进程内有效，或远端会话已过期，界面说明原因并保留只读历史和草稿。
恢复请求失败时，顶栏显示失败状态。若原编号和恢复能力仍可用，用户可从会话菜单选择「立即唤醒进程」重试。
用户也可选择「由 DSH 接管」或另开新会话。
任何续聊请求都不能用 `session/new` 在原历史下创建新远端会话。

#### 由 DSH 接管

用户确认「由 DSH 接管」后，DSH 在同一条原生会话（`session-<uuid>`）上接手执行，保留工作区归属、逻辑身份和完整 V4 历史。
接管成功后原 ACP 绑定转为 `released: true`，无法切回 ACP。
接管后若用户需要从已有历史另开一条路线，直接使用 DSH 原生会话分叉功能。

仅在回合已结束、不在启动或取消中、没有待审批请求、没有待回答提问且没有排队追问时，确认面板才允许直接接管。
否则面板列出阻塞原因，只有用户显式选择「强制接管」才中止当前回合并丢弃待审批请求和待回答提问。
强制接管还要核对用户确认的队列修订号 `confirmedQueue`，队列变化后须重新确认。
接管持久化成功后才清除队列。
运行中、启动中、取消中、待审批、待回答提问或仍有排队追问时，输入区底栏保持安静不显示接管按钮；
待当前 ACP 会话告一段落（已建立会话且无上述阻塞项，亦未处于已有主按钮的只读/恢复失败横幅状态）时，
输入区底栏在接收方与运行时状态旁显式展示「由 DSH 接管」按钮，点击打开同一确认面板。
顶栏 `ACP · <配置档>` 沿用原生 `AgentPresetLabel` 的静默样式（22px 高度、无边框透明底色、
`IconAgentPresetOutlineRegular`、超宽省略与 540px 容器下自动让位，悬停展示目录与运行时状态，不附加额外状态点）；
接管、唤醒与断开进程通过 DSH 原生 `ctx.contextMenus` 注册到会话顶栏 `…` 菜单 `sessionHeader`、
侧栏会话右键菜单 `session` 和中控台进程行 `acpProcess`。
顶栏和进程行还提供重命名，侧栏沿用原生重命名与归档。
各入口共用 `shell.overlay` 弹窗宿主，配置档或远端编号缺失、进程退出后无法恢复等只读提示中仍保留接管按钮。

确认框说明「保留对话历史，无法切回 ACP。」操作其他会话时，同时显示目标对话标题。
仅当远端编号有效且智能体明确支持删除（`canDeleteSession === true`）时，
另起一行用红字和垃圾桶图标提示「接管成功后将尝试删除远端会话。」
确认前取消不改变对话或队列。提交后显示「正在处理…」，禁用取消和重复提交，等待结果后再关闭。
接管失败时弹窗保持打开并显示错误。

`release` 请求的 `confirmedDeleteId` 携带本次提示对应的远端编号，无删除提示时为 `null`。
Host 拒绝缺少确认或删除目标已变化的请求，并对非强制接管复查当前状态，避免中断正在工作的会话。
接管前检查原生会话控制器是否可用，并在预设服务可用时通过 `agentPresets.resolve()` 预检默认预设。
预检还要确认绑定可以写入，失败时保留运行中的 ACP 进程和待审批请求。
只有 `resolveAgent` 成功返回当前会话的原生 Agent，且新归属已写入存储，才对用户和其他插件报告接管成功。
若原生 Agent 已激活而写入失败，原生和 ACP 均暂停发送，保留远端和草稿，允许在存储恢复后重新确认接管。
重启后按最后一次成功保存的归属继续，禁止从未保存的交接状态自动重试删除。
若会话尚未记录预设，则将 `composedPreset(agent.ctx)` 通过 `agentPresets.select()` 写入 `agent-preset/selected`，
使 DSH 原生回合前预设选择器即时显示当前预设。
接管完成后顶栏来源徽标仍保留包含接管完成状态的 `Tooltip` 提示。

只有用户确认、`bridge.releaseToDsh` 成功且已接管状态保存成功后，插件才对已确认的远端编号尝试一次 `session/delete`。
空闲进程在断开前复用现有连接，已休眠或被强制停止的会话在后台尝试删除，`dispose()` 等待在途请求收尾。
编号无效或智能体未明确声明支持删除时，插件不会为删除启动外部 CLI。
接管成功不保证远端已删除。删除失败、连接断开或旧进程迟到的消息都不能撤销接管或改写原生历史。

#### 在中控台管理进程

每个由 DSH 托管的 ACP 子进程从实际启动到退出只占一行。
宽栏和窄轨按同一口径计入总数。进程行区分预加载、启动、执行、待审批、空闲保活和正在停止。
进程退出即移除该行，保留会话历史。仅有启动请求或历史记录都不足以判定进程存活。
外部独立运行的守护进程不计入。

进程行显示配置档和当前状态，突出标识正在查看的会话。
用户可以回到对应对话，也可以直接停止进程。预加载进程在首条消息发出后原位关联新会话。
同一进程有多条待审批请求时，进程行突出显示待审批数，用户可原地逐条审阅或打开来源会话。
每条请求独立答复，新增或结算审批都不改变进程数。

#### 启动、交互与恢复

当 `sessions` 不为 `false` 且宿主提供 `connection` 服务时，`AcpSessionManager` 在 `acp_session` 中保存记录，
通过同源路由 `/api/acp-agents/sessions/{events,state,conversation,external,action}` 提供会话服务。
插件不再注册独立 `acp-sessions` 主面板，也不再添加侧栏「新 ACP 会话」入口、
收起态快捷新建按钮或 `acp.session.new`（`Mod+Shift+N`）快捷键；
新建与续聊全部发生在 DSH 原生「新会话」Hero 与原生会话视图内。

- **共享协议与启动校验**：复用 `acp-core` 的 8 MiB 行上限 NDJSON 传输、分组 `configOptions` 解析、
  严格 `protocolVersion === 1` 校验、`-32000` 登录提示与 EOF 优先的进程收尾梯子。
  `initialize` 始终声明 `clientCapabilities.session.configOptions.boolean: {}` 并解析
  `agentCapabilities.promptCapabilities`（`image`、`audio`、`embeddedContext`）。
  出站 RPC 超时通过 `AbortSignal` 取消，发出 `$/cancel_request` 并及时移除 `pending` 登记防止泄漏；
  启动完成前的入站 `elicitation/create` 与 `session/request_permission` 直接按拒答/取消结案，不再返回 `-32601`。
- **实时更新与恢复**。
  对话按修订接收增量，重复内容只显示一次，漏掉更新或宿主重启时按最新已落盘的原生会话与绑定元数据重建。
  长回复中断时保留最近保存的内容并标明中断。
  任一窗口手动停止生成，都会暂停该会话的排队追问。
- **统一原生 Hero 入口**。不再维护独立的 `acp-sessions` 面板、`sidebar.panellist`「新 ACP 会话」入口、
  收起态快捷新建按钮、`collapsedNewButton` 设置或 `acp.session.new` 快捷键；
  改为在 DSH 原生「新会话」Hero 的 `conversation.hero.agentPreset` 槽位以 `priority: -1` 覆盖原生芯片（仅在交互式
  会话可用且存在已启用 ACP 配置档时挂载，停用或关闭时自动让位给原生 `AgentPresetSeat`）。
  点击该芯片在原位打开选择面板，顶部固定两个等宽标签「DSH 预设」和「ACP 智能体」，下方仅显示当前标签的可滚动列表。
  新空白会话的初始模式依次按「显式聚焦或调用 > 工作区 `defaultMode`（由工作区默认预设插件提供）> 全局 `defaultMode`
  （`native` / `acp` / `last`，默认 `native`）」解析；解析到 ACP 时，默认智能体依次采用工作区 `acpProfileId`、
  全局 `defaultMode === 'last'` 且存在有效记录时的 `lastExecutor.profileId`、插件设置中的全局默认智能体、
  首个启用的智能体，跳过已停用或删除的项，若无可用 ACP 智能体则回落原生模式。
  原生预设列表以宿主提供的可选名册为准，内置预设使用宿主词典，自定义预设沿用声明文案。
  每个空白 `sessionId` 各自保留所选模式（原生或 ACP）、`profileId` 与临时选项，
  在「DSH 预设 ⇄ ACP 智能体」标签切换以及查看其他会话再返回后均不丢失；
  在 Hero 上点击工作区芯片切换工作区（调用 `uiWorkspace.openWorkspace` 且不在 `uiWorkspace.startSession` 内）时，
  将当前空白会话已选的模式、智能体与临时选项迁至目标空白会话，
  而从侧栏新建会话（`uiWorkspace.startSession`）则按目标工作区自身默认项解析。
  临时改选不写入默认值，设置默认值也不会切换当前已有选择或启动智能体。
  点击标签或用左右键切换立即生效，保留草稿，列表滚到勾选行。
  点具体条目可改选并关闭面板，按 Esc 或点外部只关闭面板。
- **新建会话与预加载**直接运行在 DSH 原生「新会话」Hero 内，天然继承原生 `FishLogo`、背景交互、
  工作区与 Git Worktree 选择器、透明顶栏拖拽区、列宽轴与 Lexical `DraftEditor`。
  `conversation.hero.options` 在 ACP 模式下挂载预加载与「关闭当前客户端」刷新控件（不产生空白对话记录）；
  在预加载或启动子进程前，Hero 输入栏先按已持久化的 `observed_options`、`observed_catalog`、
  按配置档记忆的 `preferences` 与当前空白会话的临时草稿选项渲染离线控制项：用户在会话中、
  预加载态或离线 Hero 切换模型或推理档位时（离线经 `profile_config` / `profile_model`），
  Host 按配置档记住这两项偏好（不记忆权限模式 `mode` 或其他配置项，也不影响单次委派 `ask_acp`；
  若 agent 广告 `""` 作为有效选项，如 `@deepseek-ai/dsh-acp` 的「Provider default」，交互式推理档位偏好会保留 `""`，
  而静态 `profile.sessionOptions` 仍拒绝空字符串或纯空白），后续新建会话或预加载该配置档时自动沿用，
  遇旧值失效则记诊断跳过并回落默认值；离线修改 `mode` 或其他非模型配置项仅保存在当前空白会话，
  随 `stage` / `create` 的 `preferredOptions` 生效且不覆盖 `observed_options` 基线，下一个全新空白会话恢复默认。
  默认在发出首条消息时携带当前空白会话编号与 `preferredOptions` 发起创建：
  继承其工作区与有效工作目录（含 Git Worktree 检出路径），
  无存活 `Agent` 的空白会话（`agents.get(id) === undefined`）原位接管，已被存活原生 `Agent` 持有的空白会
  话则新建 ACP 归属的原生 V4 `Session` 并平滑切换 `main.conversation`（保留原 `0` 回合空白会话供复用，
  避免日后「由 DSH 接管」时旧 `Agent` 缓存 `lastTurn === 0` 导致重复 `turn: 1`）；
  若主动预加载，或当前配置档启用了按 profile 的 `autoLoad: true`（默认 `false`），
  中控台显示已启动的进程，侧栏不产生空白会话，发送首条消息时直接复用该预配置进程。
  自动预加载仅在主视图原生 Hero 空白会话、工作区默认项已就绪且 `cwd` 非空、未在提交或加载中、
  且尚无匹配 `(profileId, cwd)` 的暂存客户端时触发，并对每次具体选择（`sessionId`、
  Hero 选型代次、`profileId`、`cwd`）最多触发一次：用户手动取消加载、关闭当前客户端，
  或自动加载失败、进程异常退出/空闲休眠后绝不循环重试；切换至另一启用 `autoLoad` 的配置档、
  切回 DSH 预设再切回 ACP、同页切换工作区/Worktree 改变 `cwd` 或进入新的空白会话时视为新选择重新触发，
  用户也随时可手动点击「加载 ACP 客户端」重试。
  在同一空白会话内从 ACP 切回「DSH 预设」时保留已预加载的 `staged` 客户端不断开；切换配置档、
  点击刷新图标或非 `autoLoad` 下改变工作区/Worktree 导致 `cwd` 变更时关闭暂存客户端。
  可选插件 `dsh-first-message-motion` 启用时，输入框以动画移到首条消息的位置；插件未安装、停用或出错时，
  建立和打开会话的流程不变。
- **模型预设与发送前确认**。已预加载的客户端和已有会话提供模型选项时，用户可以从输入栏的模型按钮保存和切换组合。
  启用可选的「模型预设」插件后，每个智能体拥有独立列表，滑块、排序和编辑与原生模型预设保持一致。
  停用后仍可手动选择模型与推理等级。
  ACP 会话不显示原生团队协作按钮。
  - 插件设置页可用上次观测到的名称、分组与各模型的等级编辑预设，无需启动外部进程。
    智能体只公布当前模型的等级时，其它模型的未知等级留待切换时验证。
    明确失效的预设保留原位并禁选。
  - 切换先选模型，再按智能体新公布的选项选择等级。
    省略等级沿用智能体当前值，显式空字符串是单独的选项。
    若只成功了一步，显示实际状态与冲突原因。
    配置仍在切换或冲突未解决时，首条消息、后续消息、插话和队列发送均须停止，保留草稿、附件和队列。
    用户重新选择有效项后自行发送。
    所有相关选项消失时，用户可明确确认采用智能体当前配置。
  - 会话重置和最近使用共用每个会话最后实际发送的组合。
    按智能体汇总最多 50 个可见普通对话的摘要，不读取正文，不计入未发送的选择。
- **嵌入原生输入栏、路由包装与多模态附件**直接复用原生 `InputBar` 与 Lexical `DraftEditor`：
  通过 `conversation.input.{placeholder,left,right}` 注入占位文案、预加载芯片、权限模式与附加配置选择器、
  条件式「由 DSH 接管」按钮以及合并带搜索的 `Model + 推理等级` 按钮，并将 `[data-acp-primary]` 主操作按钮（发送 / 排
  队 / 插话 / 恢复队列 / 两段式停止）经 `createPortal` 挂到原生 `.trailing` 容器最右侧（即使语音输入展开也不位移）。
  `conversation.hero.frame` 以捕获阶段拦截 `[data-composer-card]:has([data-acp-composer])` 内
  的 `Enter` 与 `Cmd/Ctrl+Enter`，完整避让中文输入法组字（10ms `compositionend` 保护、
  `[data-composer-composing]`、`isComposing`/`keyCode === 229`）、触发菜单候选与已认领的斜杠命令。
  插件在生效期内薄包装 `ctx.conversation.{sendSession,send,cancel}`，
  按 `isAcpOwned(sessionId)` 将外部调用路由到所属会话并在卸载时还原。
  `sendSession` 在原会话运行时按调用方选择入队或插话，宿主确认成功后才调用 `accept` 并释放已提交附件。
  活跃 ACP 会话的提交统一走原生 `SessionInputShell.submit()`（`SubmitMachine`），
  复用编辑器冻结（`phase: 'sending'`）、前置斜杠命令裁定、引用/引用块展开与 `retainSuffixOf` 草稿清理；失败时由原
  生 `InputBar` 弹出单条错误 `Toast`（`phase === 'sending'` 期间清理 store 错误以免 `AcpComposerDock` 重复弹窗），
  缺少 `shell.submit` 的回退路径同样在引用与引用块一致时保留发送期间追加的后缀文本。
  按钮 `aria-label` 在按住修饰键时保持固定、绝不客户端翻转，
  仅在可插话且当前为纯消息草稿时设置 `aria-busy="false"`（发送中为 `true`，其余省略），
  从而兼容 `dsh-composer-queue-indicator`；支持插话时 `Cmd/Ctrl+Click` 也直接按互补模式发送。
  通过 `ctx.conversation.blocks` 将配置档或远端编号缺失、进程退出后无法恢复或恢复失败的会话锁定为只读，
  仅清除由本插件自身写入的锁定记录，绝不覆盖其他插件的锁。
  发送时从 Lexical `draftSnapshot` 序列化文本、引用与引用块，并按 `promptCapabilities` 门控多模态附件：
  图片（PNG/JPEG/WebP/GIF）在 agent 声明 `promptCapabilities.image: true` 时编码为 base64
  发往 ACP 并经宿主 `attachments.admitPromptContent` 写入原生 V4 图片块，未声明支持时在发送前明确报错并保留草稿；
  单张图片最大 22.5 MB，超出时在读取前提示并保留草稿。
  一次请求的总大小沿用 DSH 默认的 300 MiB 上限，超出时返回 413，不把它当成格式错误；
  文件附件在支持 `embeddedContext` 且具备路径/URI 时发送 `resource_link`，否则回退文本摘要。
  未提供路径、URI 或文本时仅有文件名可供引用。
  附件标识无法完整解析时保留草稿，不提交残缺的消息。
  上下文占用始终使用原生 `ContextMeter`：Host 按当轮 `usage_update.used` 将多步累计 `PromptResponse.usage`
  拆分为 `assistant/attempt` 与 `assistant/message` 以分别保真计费总量与单窗占用，
  Client 在 ACP 持有会话期间将实时 `usage_update`（`used / size`）同步到 `contextPressure` 投影；
  移交 DSH 接管（`released: true`）后继续保留单窗基线（叠加原生 surface delta 与当前原生模型窗口），
  直至首个原生回合写入新的单步用量采样才交回宿主投影，插件卸载时恢复原生 face。
- **听写与校对**。新建页和已有会话使用同一套听写控件。
  切换识别引擎后，仍可按口述润色设置自动或手动整理。
  原文与润色结果可以就地切换。草稿术语校对独立检查键入、粘贴和听写的文字，用户确认才修改。
- **阅读与回看**沿用原生列宽和 `ui-chat` 工作步骤展示偏好，跟随宿主的默认值和已保存的选择。
  简洁模式显示类别摘要，隐藏已结束的推理预览。标准模式补充实时详情。
  详细模式平铺正在进行的步骤，按组展示历史。完全展开模式始终平铺。
  其余模式遵循用户选择的收起时机，以及收起后保留全部回复或仅保留最终回答的偏好。
  切换模式保留手动展开状态，整轮收起时才重置内部展开项。
  停止或失败的轮次保持展开。工具行保留动作图标、摘要、文件增删统计和非零退出码，展开可查差异和命令输出。
  通知、错误和只读提示均有状态图标。运行时每秒更新耗时。
  悬停轮末可复制回复、查看时间戳和 agent 上报的模型、用量与费用，末轮操作始终可见。
  `NativeSessionBridge` 向 `assistant/message.message.source.model` 写入实际协商模型 ID（未广告时回落配置档 ID），
  在 ACP `usage_update` 上报有效正整数 `size` 时去重追加 `request/context`（`contextWindow`），
  在 ACP `usage_update` 上报有效正整数 `size` 时去重追加 `request/context`（`contextWindow`），
  并在 `session/prompt` 返回符合 `dsh-token-meter` 会计约束的 `usage` 时挂载到闭合记录（若当轮上报
  了 `usage_update.used` 且小于累计输入，则将超出部分拆至带 `finish` 标记的 `assistant/attempt`，
  确保 `tokenUsage` 与 `TurnUsagePanel` 保持精确累计计费与缓存命中率，
  而持久化 `contextPressure` 记录单窗占用；残缺或矛盾计数严格丢弃、绝不伪造）。
  对于初始参数为空的 `pending` 工具调用，`NativeSessionBridge` 推迟发布 `tool/call`，直到后续 `tool_call_update`、
  `elicitation/create` 或回合收尾补齐参数与语义（兼容 `ToolCall.name` 与 `_meta.claudeCode.toolName`
  / `_meta.toolName`）；将步骤/待办（`update_steps`、`TodoWrite`、`update_plan` 等）、
  补丁、代码执行、网页搜索、文件匹配、技能、子智能体与计划提交归一为 DSH 原生工具事件（补齐多方言参数键名、
  修复 `read` 的 `totalLines`，并保证 `todo/write` 晚于对应 `tool/call` 且去重相邻相同清单）；其余未映射调
  用由客户端注册的 `tool.call.toolview`（`key: 'acp_tool'`）专属视图 `AcpToolRow` 覆盖全部 10 种标准 `ToolKind`、
  8 语标题、`update_focus` 单行降噪、MCP 名称美化、`locations` 跳转、`meta.diffs` 与去壳输入/输出展示。
  `contentBlockText` 将 `resource`、`resource_link` 与媒体 `ContentBlock` 投影为可读文本，
  不在流式回复或工具输出中静默丢弃。
  运行中的 ACP 会话在对话与输入区域内拦截 `Esc Esc`（跟随 `shortcuts.stopSequenceMs`，
  避免触发 DSH 原生 `session/cancel` 报错），首组双按优雅取消、运行中已取消态再次双按升级强杀，非 ACP、空闲、
  待审批与弹窗打开时原样透传；Session Panel 内联运行详情（`AcpActivityItemContent`）使用原生 `StateDot` 展示状态点。
- **追问队列、原生计划栏与停靠区**：不再维护独立的 `AcpPlanDock`，
  计划进度直接由 DSH 原生 `TodoPanel` 渲染 `NativeSessionBridge` 写入的 `todo/write` 事件。
  `conversation.input.dock` 在输入区上方承接追问队列 `AcpQueueDock`、无中控台时的最小化提问恢复条与只读接管横幅；
  `conversation.composer.dock` 承接瞬时错误 `Toast` 与中控台 `PermissionNotice` / `QuestionNotice`。
  运行中主操作区对齐原生 `InputBar` 的单一主蓝色按钮姿态：草稿为空、
  只读或处于 `cancelling` 时仅显示停止按钮（`cancelling` 态为红色两段式强制停止按钮，
  确保随时可强杀）；输入草稿时仅显示语义主蓝色发送/排队/插话按钮，
  仅当追问提交正在途且未取消时在旋转的原生 16×16 圆弧加载图标旁并列显示停止按钮。
  `enqueue` 在途时立即呈现本地乐观回显行（`data-submission-echo`，显示附件芯片、
  预览、`queue.sending` 状态与禁用按钮，收到服务端回执后无缝替换、失败时移除）；
  SSE 先到 `state` 帧而详情未到（`awaitingDetail`）时保持已有队列行挂载并锁定行操作，避免卸载或折叠闪烁。
  `AcpQueueDock` 对齐原生 `QueueDock`：单条排队项无标题栏并在行首显示队列图标；
  2 条及以上显示计数标题栏且默认折叠（编辑中、恢复未保存编辑稿或含 `review`/`blocked` 行时保持展开，
  队列清空时重置回折叠）；附件芯片使用 `FileTypeIcon`，正文在可用时经 `conversation.user.text` 渲染（回退纯文本）；
  操作按钮顺序为 `[编辑, 删除, 发送/插话]`（编辑态 `[保存, 取消]`）；不可用的插话按钮仅在 `readOnly` 下省略，
  其余场景保持可见并禁用（不挂 `data-acp-queue-steer`），悬停 `title` 明确说明原因（`steerUnsupported`、
  `steerBlockedInteraction` 或 `queue.steer.unavailable`）。
  用户可以逐条编辑、移除，或在空闲时立即发送。
  宿主按会话串行处理队列，每条追问的正文、图片及文件引用独立写入 `queued_prompts` 后才确认。
  远端编号已知时，宿主也要先确认原会话的绑定已保存。
  只有启动时的占位记录不足以恢复已知的接收方。列表和伴侣查询仅含队列数量与修订号。
  当前会话详情返回追问正文、附件名称和状态，图片内容不经 SSE 回传。
  编辑、移除和发送必须匹配消息标识与版本。清空文字、失焦都不能删除消息。
  保存失败保留编辑稿。编辑期间条目已出队或被改写时，将尚未保存的变更追加到原会话草稿，追加失败保留可复制的文字。
  只有原进程的正常回合结束才能自动发出队首。停止、异常结束、归档、重连和宿主重启不会触发发送。
  发送前先保存发送中标记，拒写时保留队首并提示检查存储。
  宿主受理发送后清除记录。发送中异常中断或清除失败时，界面要求核对历史，再逐条决定重发或移除，禁止自动重放和批量插话。
  当 agent 在 `initialize` 响应的顶层 `_meta.steering.supported: true` 声明支持运行中插话时，
  进一步按能力开启基于 `_session/steering`（始终携带 `_meta.steering.idleBehavior: 'promptRequired'`）的原生插话发送：
  经 `configForms.get('ui-conversation')` 实时跟随 DSH 通用设置中的「繁忙时的发送行为」（`busyEnter`:
  `queue`/`steer`），运行中非空草稿支持 `Enter`/主按钮与 `Cmd/Ctrl+Enter` 在排队与插话之间互补切换，
  草稿为空且队列中所有条目都可发送时展示原生 `placeholder.steerQueue` 提示并支持 `Cmd/Ctrl+Enter` 按顺序逐条插话，
  `AcpQueueDock` 运行中为可发送的队列项提供「插话发送」（`queue.steer`）按钮。
  等待审批或回答、启动或取消期间，以及没有可插话的 `session/prompt` 或智能体未声明支持插话时，只允许排队。
  Host 按会话串行化插话请求：返回 `injected` 时先封口在途流式回复并追加 `kind: 'user', steered: true` 条目，
  前端在原 turn 时间线内以内联 `UserMessageBubble` 渲染插话消息并保持含中途插话的轮次始终展开不可折叠，
  整轮耗时与用量仍锚定开轮用户条目；
  返回 `promptRequired` 且原回合已收敛回 `idle`（或请求到达时已处于正常 `end_turn` `idle`、
  队列为空且无待审批/提问/冲突/取消/归档/交接）时，
  由 Client 与 Host 自动无缝回退为标准 `session/prompt`（不写入 `queued_prompts`）；若原回合仍阻塞、
  以异常 `stopReason`（`cancelled`、`refusal`、`max_tokens`、`max_turn_requests`）结束、
  存在待处理队列项或接收方已变化，则返回 HTTP `409`（`queue-changed`）并保留草稿/队列项与错误 `Toast`。
  停止按钮沿用原生主色圆底与圆角方块图标，已结算权限以折叠回执保留在对话流中；瞬时错误通过原生 `Toast` 气泡提示；
  按会话保留输入草稿，仅在发送被 Host 受理后清空。
- **ACP 进程生命周期与续聊**。持久对话与 ACP 子进程分别管理。
  - **能力与状态展示**。`canLoadSession` 记录智能体是否支持 `session/resume` 或 `session/load`。
    会话摘要与详情提供 `hasSession`、`acpSessionId`、`canLoadSession` 与 `canDeleteSession`。
    输入区底栏与「更多」菜单以轻量文字如实反映当前是「进程运行中」、「进程运行中 · 仅当前进程内保活」、
    「进程已休眠 · 发送时自动恢复」还是「进程已停止 · 不支持恢复上下文」；中控台状态指示只反映对话活动、
    待审批与错误状态，不用绿点表示空闲进程常驻内存。
  - **会话生命周期与工作区/MCP/模式完整度（ACP v1 Stable）**：
    - **有意排除项**：外部 ACP CLI 自行管理登录态，
      因此插件有意排除 `authenticate`、`logout` 以及非会话类额外 `initialize` 能力；
      同时不在插件 UI 中重复实现外部 `session/list` 列表面板（由 DSH 原生侧栏与 `dsh-session-list` 统一承担会话列表）。
    - **会话恢复与退出（`session/resume` / `session/load` / `session/close`）**：
      交互式续聊在 `'suppress'` 模式下优先调用 `session/resume`。
      仅当智能体未声明该能力且支持 `loadSession` 时，才调用 `session/load` 并过滤重复历史。
      `session/resume` 始终随请求发送 `mcpServers`（含空数组 `[]`，与 `session/new` / `session/load` 保持一致）。
      仅声明 `sessionCapabilities.resume` 的智能体也可续聊与空闲休眠。
      接入外部既有会话时在 `'replay'` 模式优先使用 `session/load` 将历史重放写入原生 V4
      事件（连续 `user_message_chunk` 合并为同一用户回合），仅支持 `resume` 时创建 0 回合空原生会话。
      非强制断开/休眠且未删远端时，若广告 `sessionCapabilities.close`，
      在 EOF 梯子前发送限时 `session/close`（`forceKill: true` 或已调用 `deleteSession` 时跳过）。
    - **枚举与接入外部会话**。
      协议与伴侣层通过 `GET /api/acp-agents/sessions/external`、`acpSessions.listExternalSessions`、
      `acpSessions.attachExternalSession` 与 `attach_external` 动作开放枚举和挂载，
      并拒绝重复挂载同一外部 `acpSessionId`。
    - **工作区 `additionalDirectories`**：自动从 `workspaceRegistry.environments` 解析并去重（排除主 `cwd`）附加目录；
      仅在 agent 广告 `sessionCapabilities.additionalDirectories` 时随 `session/new` / `load` / `resume` 发送。
      `ask_acp` 显式传入非空 `additionalDirectories`（相对路径按 `cwd` 解析）时标记为必填，
      若目标 agent 未声明支持则以 `AcpError('configuration', ...)` 明确失败；
      未显式传入时自动附带多根工作区目录且遇不支持静默省略。
    - **双层 `mcpServers`**：
      仅由所有者在全局（`config.mcpServers` / `acp_settings`）与按智能体（`profile.mcpServers`）配置，
      绝不暴露为 `ask_acp` LLM 工具参数。
      按 `name` 合并（profile 原位覆盖全局并追加新项）；`stdio` 线上载荷省略 `type` 字段，
      `env` 与 `headers` 统一序列化为 `{ name, value }[]`；
      未声明 `mcpCapabilities.http` 或 `mcpCapabilities.sse` 时明确失败。
      分享 JSON 复制同时脱敏 `profile.env` 与所有 MCP `env`/`headers`；
      变更全局 `mcpServers` 会使空闲预加载 Hero 客户端失效重建。
      该配置仅携带经 ACP（`session/new` / `load` / `resume`）额外注入的 MCP 服务器，
      各外部 CLI 自身已配置的用户或项目级 MCP 仍会照常加载且不在此处显示；设置页与编辑器提示避免重复填写，
      以免部分智能体（如 `agy acp`）挂载重复实例（`<name>_<hash>`）。
    - **布尔配置项与顶层 `modes`**：`initialize` 显式声明 `clientCapabilities.session.configOptions.boolean: {}`
      并解析 `agentCapabilities.promptCapabilities`；
      `sessionOptions` 支持非空字符串或布尔值（静态 `profile.sessionOptions` 继续拒绝空字符串与纯空白）；
      向 `session/set_config_option` 下发布尔值时严格携带 `type: 'boolean'`。
      当 agent 仅返回顶层 `modes`（`SessionModeState`）而未在 `configOptions` 公布 `mode` 时，
      自动合成 `mode` 配置项，经 `session/set_mode` 完成协商、恢复与切换（豁免 `strictConfigReceipt`），
      并在后续 `config_option_update` / `current_mode_update` 中保持同步。
  - **恢复会话配置**。`session/resume` 或 `session/load` 被拒时直接报错，保留草稿和「由 DSH 接管」入口。
    恢复成功后，按「模型 → 推理档位 → 其它选项 → 权限/模式」顺序经 `session/set_config_option` 恢复该会话保存的配置。
    若响应省略 `configOptions`，仍按已保存的选项尝试恢复，避免在休眠、断开、进程退出或 DSH 重启后丢失设置。
    模型或推理等级无法恢复、遭拒或缺少确认时，保留可操作的客户端并按发送前确认流程处理。
    其余已移除的旧选项值记诊断并跳过。
    智能体仍声明支持却静默更改已下发的权限或其它配置时，插件明确报错。
    运行期间收到 `config_option_update` / `current_mode_update` 时即时持久化。
  - **按需自动唤醒、按 profile 保活与分离收尾**。
    可恢复的会话在离线或休眠后保留可编辑输入框，用户发送消息或修改会话配置时自动唤醒原会话。
    闲置超过该 profile 的有效空闲超时（优先取 `acp_settings` 中的按 profile `idleTimeoutMs` 覆写，
    其次取 `profile.idleTimeoutMs`，最后继承全局 `sessionIdleTimeoutMs`，默认 15 分钟，
    `0` 关闭该 profile 的自动休眠）后 Host 自动优雅回收子进程，不污染对话记录也不刷新 `updatedAt`；
    仅在当前进程内保活的会话不自动休眠，进程结束后显示只读提示与「由 DSH 接管」。
    profile 可显式设置 `teardownMode: 'detach'`（默认 `'kill'`）：当 stdio 子进程仅作为外部常驻守护进程的附着桥接器时，
    正常休眠、`disconnect` 或插件卸载 `dispose` 仅发送必要的取消通知、
    关闭 `stdin` 并在 `disposeEofGraceMs` 内等待桥接进程自行退出，
    不升级调用 `child.terminate()` 也不因外部守护进程组仍存活抛出 `AcpCleanupError`；
    而用户在界面二次点击「强制停止进程」（`cancel(id, true)`）及单次委派超时强退仍强制终止失控的桥接子进程。
  - **自主唤醒轮次（`source.acpWake`）**。已连接的 ACP 子进程在空闲时主动推送内容、工具、
    审批、提问或开始通知，插件以原生 V4 `user/message` 开启独立回合，避免将输出追加到上一轮已结束的用户回合。
    `source.acpWake` 记录来源（默认 `acp:autonomous`）、摘要和可选的触发原因。
    自主轮次沿用 `sessionPermissionOf(profile)` 权限策略，支持停止和排队追问。
    收到结束通知或静默一段时间后结算，仅在正常结束且原进程仍连接时自动发送追问。
    自主轮次以紧凑的回合头标明唤醒来源，与用户发言清楚区分。
    步骤、工具和用量沿用同一套原生展示。
  - **伴侣服务契约（`@miorin/dsh-acp-agents/companion`）**。
    Host 在具备 `connection` 的作用域内提供 `acpSessions`。
    伴侣插件可以查询会话、订阅状态变更、枚举和接入外部会话，不能代发消息、注入回合或订阅原始扩展帧。
    `isAcpOwned(id)` 为真时，宿主 `agent/pre-step` 钩子拦截原生 LLM 步进，确保执行权归属一致。
    在 Client `layout` 作用域内经 `scope.provide('acpActiveSession', ...)` 暴露引用稳定的 `acpActiveSession` 快照
    服务（`panelActive: false`，按主视图报告 `view: 'hero' | 'conversation' | 'none'`、会话与 Hero 上下文变更，
    插件停用时随 Cordis 作用域自动卸载）。
    `getHeroTarget()` 报告当前新会话选择器的有效接收方。回退等操作可据此提示用户核对重发目标，不改变当前归属。
    `getAgentRoster()` 供工作区菜单读取启用的智能体名称、标识、全局新会话默认模式（`defaultMode`）和全局默认智能体。
  - **创建即进页、两段式停止与跨会话隔离**：`create` 要求非空首条消息，
    校验后立即建立记录（写入首条用户消息与自动标题）并返回 `id`，后台拉起进程，前端立刻切入对话页且启动期间可随时取消；
    运行中首次点击停止发 `session/cancel`（不往聊天流写永久 `cancelling` notice），
    若 agent 挂死未收敛可二次点击「强制停止进程」直接终止子进程；菜单以「断开进程」（`disconnect`，不污染记录、
    不改变侧栏排序）替代易混淆的「关闭」；`busy`/`sending` 按会话隔离，按配置档记住交互式会话上次选择的模型与推理档位。
    宿主负责顺序发送追问，切换面板或关闭页面不影响出队。
- **权限审批**可从中控台的进程行（经 `conversation.composer.dock` 的 `PermissionNotice`）
  或无中控台时的临时接管卡片打开。
  启用中控台时，输入框下方露出的窗沿显示第一项和队列计数，点击后向上展开，操作按钮随面板排版，
  避开窗沿；两处共用面板，保留命令、差异、原始详情和 agent 提供的全部选项。
  从中控台打开且仅有一次性允许与拒绝时，独立操作栏把拒绝放在靠近触发点的一侧，其他组合随面板换行排布。
  Esc 和外部点击只关闭面板。
  停用中控台或注册失败时，仅在待审批期间通过 `conversation.composer`（`priority: 1`）临时接管输入区：
  标准 2 选项（`allow_once`、`reject_once`）或 4 选项（附加 `allow_always`、
  `reject_always`）审批优先经原生 `conversation.approval.card`（携带关联 `dshCallId`）渲染，
  其余非标准选项组合回退 `AcpApprovalDock`。
- **逐条权限策略**：交互式会话默认遵循 `profile.sessionPermission ?? 'ask'`（可在 `ask`、
  `allow`、`reject` 间按 profile 配置）；`allow`/`reject` 自动策略优先选择 `allow_once`/`reject_once`
  并回退 `allow_always`/`reject_always`（均未提供时结案为 `cancelled`）。
  `session/request_permission` 仅传 `toolCallId` 时自动合并同会话最近缓存的 `tool_call` / `tool_call_update` 标题、
  类型、命令、差异与详情（内联字段优先）。
  每次权限请求只允许单一最终答复，取消、断开或退出时未决请求统一以 `cancelled` 结案；
  收到 `$/cancel_request` 时以 JSON-RPC `-32800`（`Request cancelled`）应答并立即撤销待审批权限或待回答提
  问（若已写入原生 `ask_user_question` 则结案为取消）。
- **交互式 `StopReason` 映射与 `session_info_update`**：
  全部 5 种 ACP v1 `StopReason` 均如实映射至原生 V4 `turn/end`（`end_turn` → `completed`；`cancelled` → `aborted/user`；
  `max_tokens` → `max-tokens`；`refusal` → `error/ACP_REFUSAL`；`max_turn_requests` → `error/ACP_MAX_TURN_REQUESTS`），
  非正常结束时保持子进程 `idle` 可继续对话并向客户端广播 `stopReason` 以暂停追问队列自动发送。
  `session_info_update` 在标题未固定时支持 `title: null` 回退至首条用户消息首行（否则回落会话 ID / 配置档名），
  并同步解析合法 ISO 8601 `updatedAt`（忽略 `null` 与非法时间串）。
- **结构化表单提问（`elicitation/create`）**：
  仅在交互式会话的 `initialize` 握手中声明 `clientCapabilities.elicitation.form: {}`（单次委派 `ask_acp` 省略该能力，
  收到 `elicitation/create` 时直接返回 `{ action: 'decline' }` 以保持非阻塞）。
  交互式提问绝不随 `sessionPermission: 'allow' | 'reject'` 自动结案；取消、断开或异常退出时统一以
`{ action: 'cancel' }` 结案，存在未决提问期间阻止运行中插话（HTTP `409`）并将 `pending-questions` 计入安全接管阻塞项。
纯编解码模块 [elicitation.ts](src/lib/elicitation.ts) 严格分离 ACP wire 值（`const` / 原始 `enum`）与界
面展示文案（剥离中英文 `(Recommended)` / `（推荐）` 标记），支持单选、多选、布尔、文本、
数值/整数、空对象确认、开放联合分支、伴随自定义输入字段配对（`_meta.customAnswerFor`、
后缀命名与独立 `other`/`customAnswer`）及正则安全校验；其中 `empty-confirm` 仅在 `properties` 为空时启用，
未知非空属性类型或缺少枚举/选项约束的数组以 `unsupported-property` 拒答，
格式错误的 schema 以 JSON-RPC `-32602`（`bad-schema`）拒绝。
回写 DSH 原生转录时规范化为 ` (Recommended)` 以与 `ask_user_question` 选项及答案标签一致。
`NativeSessionBridge` 将识别到的提问工具调用与 `elicitation/create`（含顺序多请求累加/重键与独立提问合成）桥接
为标准 V4 `ask_user_question` 的 `tool/call` 与 `tool/result`（`{ answers }` / `ASK_CANCELLED` / `ASK_ABORTED`），
并在外层工具批次未排空时延迟落盘以维持严格的 V4 与 DeepSeek Messages 配对不变量，
从而直接复用 DSH 原生 `AskQuestionRow` 与 `AskQuestionCard`。
前端按是否挂载 `dsh-activity-hub` 提供双套原生风格界面：无中控台时在无待审批请求的待回答提问期间临时接管
`conversation.composer` 渲染 `AcpQuestionDock`（沿用 DSH 原生 `QuestionComposer` 布局、
原语、单选自动翻页、输入框 `Enter` 推进/提交、纯输入题首展聚焦与收起功能；
收起后恢复原生 `InputBar` 并在 `conversation.input.dock` 展示恢复条），
有中控台时通过 `conversation.composer.dock` 的 `ComposerNotice tone="brand"` 与中控台 `tone: 'brand'` 待回
答行打开 `QuestionReview` 锚定面板（通过 `<label>` 点击转发避免 `InteractionPanel` 点击守卫吞掉文字点击，
共用按 `AcpSessionStore` 生命周期自动回收的草稿与两步放弃确认，且 `QuestionNotice` 响应式订阅草稿脏态），
两处共用同一套判别联合 `AcpQuestionItem`（`select` / `boolean` / `text` / `number`）、实时校验反馈与提交控制器，
并向 `uiSession.registerPendingInteraction` 发布纯令牌 `{ key, kind: 'question', sessionId }`（同会话
存在审批时审批令牌优先）。

### 三、插件详情页图形化运行时设置（`plugins.bundle.config`）

插件在详情页（`plugins.bundle.config`，
`view === 'page'`）提供基于 `@miorin/dsh-plugin-knobs-ui` 的图形化运行时设置面板。

侧栏开合与分组偏好归共享会话列表管理，中控台独立保留自己的开合状态。

宿主覆写项持久化于独立 storage domain `acp_settings`（`layout: 'single'`，键 `'overrides'`），
经同源鉴权路由 `GET`/`POST /api/acp-agents/settings` 读写并即时在内存热生效，无需重启宿主或强杀运行中的 ACP 子进程。
8 语设置与会话文案统一以 `locale/*.json` 为单一来源；详情页设置面板（`AcpSettingsPanel`、
`AcpAgentEditorModal`）及 8 语 `settings` 词条拆分至包内按需分包 `client.settings.js`（经 `require.async`
在 `view === 'page'` 时加载），启动主包 `client.js` 仅保留核心交互与非设置文案，并在构建时裁剪宿主专用 `meta` 键、
压缩内置 CSS 与 JS（保留标识符以维持可读堆栈与外部依赖 `require`）。

- **可在线调整的运行时开关与策略**：交互式多轮会话总开关（`sessions`，
  即使 `cordis.patch.yml` 初始设为 `sessions: false` 也可在详情页重新开启；
  关闭后 `/api/acp-agents/sessions/*` 立即返回 `404`、关闭在途 SSE 连接并休眠空闲进程，不中断运行中轮次）、
  单次委派工具开关（`delegation`，默认关闭；开启后按 `maxDepth` 与启用中的智能体即时注册 `ask_acp`，
  关闭后立即隐藏工具且拒绝陈旧引用调用，同时保留 `acp:<id>` provider 与运行中的委派及审批）、
  新会话默认模式（`defaultMode`：`native` / `acp` / `last`，默认 `native`）、全局默认智能体（`defaultProfileId`）、
  全局 MCP 服务器列表（`mcpServers` JSON）、可恢复会话空闲休眠时长（分钟输入 `0`–`1440`，
  `0` 关闭，支持一键恢复基线）以及每个 ACP 智能体的启用/停用开关（`enabled`）、单次委派权限策略（`permission`:
  `reject`/`ask`/`allow`，即时作用于下一次委派）、交互式会话权限策略（`sessionPermission`: `reject`/`ask`/`allow`，
  即时作用于运行中及新建的交互式会话权限请求）、空闲休眠分钟数覆写（`idleTimeoutMs`: `0`–`1440` 分钟，
  支持设为 `0` 常驻或重置为继承全局/基线值并实时重排活跃会话定时器）与选中时自动加载客户端开关（`autoLoad`，
  默认关闭，偏离基线时显示重置按钮，并与编辑器的表单高级选项及 JSON 定义双向同步），并提供一键恢复默认覆写。
- **纯数据预设模板与通用 ACP 定义管理**：详情页内置纯数据预设目录（Codex、Claude Code、
  Antigravity、OpenCode 等，不携带代码或独立机制，点击仅将字段复制到编辑器中预填，
  目录更新不会静默改写已有定义，且支持显式「恢复模板默认值」与「恢复配置默认值」）。
  新增与编辑共用两种双向同步的通用定义形式：
  **表单（stdio 命令、逐行参数、权限策略及可折叠高级选项，含无损布尔/字符串 `sessionOptions` 与 `mcpServers`）**与
  **JSON 定义（支持粘贴导入与自动省略 `env` 及 MCP `env`/`headers` 敏感值的可分享复制）**；
  保存前固定展示完整启动命令、参数与附加环境变量键名供所有者确认。
  智能体启停、增删或编辑后由运行时注册表即时同步至 `acp:<id>` provider、
  `ask_acp` 工具枚举（仅在启用 ID 集合变化时重注册工具以保持单步引用与前缀稳定）、交互式会话入口，不打断运行中任务。
  停用或删除仍有历史会话引用的智能体时，空闲进程优雅休眠、历史原生会话保持可读且可原位交由 DSH 接管，新任务则明确拒绝。
  `cordis.patch.yml` 中的 `profiles` 继续作为初始基线配置兼容工作，
  内部配置与 `ask_acp`/伴侣服务沿用 `profile`/`profileId` 字段；
  非法或越界设置提交按原子性拒绝（HTTP `400`）且不污染已保存状态。

### 共有边界与限制

- 单次委派（`ask_acp` / 直接调用 `acp:<profile>`）与交互式多轮 ACP 会话单轮执行默认均不设最长时间限制，
  任务运行至完成、出错或由调用方/用户主动取消为止。
  用户仍可按需通过 `timeoutMs`、`profile.timeoutMs`、
  `sessionTimeoutMs` 或 `ask_acp` 参数 `timeoutMs` 显式设置任意正整数毫秒时限（不再设 24 小时上限）；
  省略或设为 `0` 表示不限时（`0` 可覆盖并关闭继承的时限）。
  启动/配置握手超时（60 秒）与交互式会话空闲自动休眠（`sessionIdleTimeoutMs`，默认 15 分钟，`0` 关闭）保持不变。
- 一次性委派（`ask_acp`）本身不支持追问、续接或同一子 agent 的多次任务。
- 三家适配器的权限模式交给各自的会话配置项：Claude 与 Antigravity 默认 `auto`，Codex 默认 `agent`（保留沙箱）。
- 默认后台委派。工具返回 `started` 与子 agent 名字，答案稍后送达。
  询问模式下 `wait: true` 也按后台委派处理。
- `ask_acp` 由独立开关 `delegation` 控制，默认关闭；仅在开启、`maxDepth > 0` 且至少有一个启用中的智能体时向模型暴露。
- `maxDepth` 按调用方真实的委派深度限制递归，设为 `0` 时不注册 `ask_acp`。
- 父会话收到最终 assistant 文本。询问模式下，父会话还会收到审批所需的操作摘要、命令或差异。
  活动历史只保存原始任务与进度字段。
- 设置面板和编辑器均按「拒绝 / 询问 / 放行」排列两种权限。
  单次委派默认拒绝，交互式会话默认询问用户。三种策略均只应答 ACP 权限请求。
  直接调用 provider 时缺少委派答复通道，询问请求按取消处理。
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
| 子 agent 要求权限 | 固定策略自动回答。`ask` 时仅发起委派的主智能体可答复，等待用户期间保留未决项。并发请求可乱序答复，过期或重复答复无效。取消时先给在途请求回 `cancelled`，再关闭 stdin |
| 子 agent 拒权后静默结束 | 委派任务末尾带有「不请求绕过沙箱、被拒后写报告」的约束；仍以空文本结束时，父会话拿到含 `permission request(s) denied` 的诊断而不是无信息的空完成 |
| 同一父会话并发委派两个同名任务 | 顶部多智能体菜单中的卡片以各自分配的名字区分。展开一张只显示那次委派的详情，状态更新时仍保持展开；输入区没有 ACP 进度行 |
| 子 agent 使用工具 | 显示已协商模型与最近仍在执行的工具。工具结束即清除或回到另一项并行工具 |
| 任务结束或启动失败 | 耗时固定，状态区分完成、取消、超时、拒绝、token 上限和错误。刷新后可回看最近终态，包含插件重载时仍在途的任务。空闲会话首次读取历史遇到暂时故障时自动重试，成功读到空列表或仅含终态的历史后停止轮询 |
| ACP 文本包含 Unicode 分隔符 | LF 分隔线路上的 JSON 消息；原始及转义 U+2028/U+2029、跨块 UTF-8 字符完整传达 |
| 后台委派 | 立即返回 `started` 与子 agent 名字。prompt 结束（若显式配置时限则在时限内）、进程在宽限内或升级终止后退出时，父会话通知和活动历史反映同一份 prompt 结果 |
| 最终答案超出 `maxOutputChars` | 按 Unicode 码点保留前缀并注明省略数量。跨分片的代理对组成一个码点 |
| 同步委派 | 固定策略下 `wait: true` 等待子进程清理完成，然后直接返回最终文本，不发完成通知 |
| 同步委派已取得答案，仍在等待进程退出 | 收尾期间先超时则报告时限，先由调用方取消则抛 `AbortError`。两种错误都附上已收到的答案 |
| 直接调用已注册的 provider | 默认不设执行时限；显式配置 `timeoutMs` 时握手和 prompt 共用同一份预算，优先取 profile 值，缺省时取插件默认值（`0` 表示关闭继承时限） |
| 后台 prompt 超时 | 显式配置时限到期后，父会话收到 `aborted` 通知，含超时原因、实际时限和已产生的文本 |
| 递归上限 | 深度达 `maxDepth` 的调用方看不到该工具，直接调用也被拒绝 |
| 取消长任务 | 先发 `session/cancel`，关闭 stdin 等子进程自行退出，超过 EOF 宽限再逐级终止；结果为 `aborted`，不留进程 |
| 子进程忽略 stdin 关闭 | EOF 宽限后升级终止，`waitForExit` 等到进程范围静默 |
| prompt 结束后无法确认托管进程全部退出 | 同步调用报错，后台完成通知的状态为 `error`。两者保留清理原因、已有的 prompt 诊断和答案 |
| 未登录或命令不存在 | 返回可操作的失败信息，父会话仍可继续使用其他工具 |
| 启动失败且回滚无法确认进程退出 | 调用方同时收到启动原因和安全的清理诊断。超时保留实际时限，调用方取消保留 `AbortError` |
| `/events` 订阅与流式输出 | 初始即推 `state` 与当前对话。`agent_message_chunk` 50ms 合并推送，权限和状态变化即时推送。 |
| 停止、归档与取消归档 | 即使智能体支持删除，停止与归档也只断开本地进程，保留原生历史、远端编号和已知能力。取消归档后立即可查历史，未唤醒前无新进程或删除请求。 |
| 归档后续聊或按需唤醒 | 发送消息、手动唤醒或修改会话配置时，模拟智能体按声明的能力收到携带原编号的 `session/resume` 或 `session/load`。两者都支持时优先用前者。恢复后仅原会话收到追问，历史无重复。 |
| 旧会话缺少有效远端编号，或仅进程内保活的会话已退出 | 只读提示说明原因，历史仍可查看。发送与唤醒均不启动新进程，用户可确认由 DSH 接管或另开新会话。 |
| 智能体拒绝恢复或远端会话已过期 | 显示错误并保留历史和草稿，不追加孤立用户消息。所有续聊路径都不调用 `session/new`，旧的 `restart.fresh` 请求也不能原位另建远端会话。 |
| 空闲休眠与配置恢复 | 可恢复的会话空闲超时后静默休眠（不刷新 `updatedAt`、不写 notice），界面保持可输入并标注休眠态。即使恢复响应返回默认值、回放旧模式或省略 `configOptions`，仍按序恢复保存的模型、推理档位与权限模式。已下架选项跳过并记诊断，智能体静默改写配置则报错且不留孤立用户消息。仅进程内保活的会话不自动休眠。 |
| 从工作区找回 ACP 对话 | 同一工作区的普通会话与 ACP 会话一起排序，标题搜索可找到已休眠和已结束的对话。打开历史不启动进程、不改变排序、不丢失其他会话的草稿。旧记录无法唯一匹配工作区时仍可在未分组中找到。 |
| ACP 会话菜单 | 侧栏沿用原生归档。顶栏、侧栏与中控台均无 ACP 独立删除入口，旧 `delete` 请求被拒绝。右键或键盘打开菜单时关闭宿主已有菜单，同一位置重复右键可关闭菜单。改名须非空，目录更新顺序不会改变操作目标，目标消失后菜单关闭。 |
| 从侧栏、搜索或进程行打开同一对话 | 侧栏只选中一行，主面板回到同一份历史和草稿。预加载进程收到首条消息后，侧栏新增一条会话，中控台沿用原进程行。 |
| 历史很多，只有三个进程存活 | 一个进程空闲保活，一个正在停止但尚未退出，一个等待两项审批。中控台共显示三行 ACP 进程，逐条审批不增加行数。停止中的进程退出后只剩两行，侧栏仍能查到原对话。 |
| 在原生界面中继续 ACP 会话 | 流式答复、插话、工具与结果按原顺序出现，重连后无重复消息或工具执行。切换会话再返回，排队、停止、审批和未发草稿仍作用于原会话；运行中与待批准状态持续同步至原生侧栏，「由 DSH 接管」前先预检默认预设，失败时保留弹窗并内联显示错误且不中断原进程，成功后记录已组合预设、原位保留未发草稿并在顶栏来源徽标悬停提示中显示已接管状态。 |
| 重启后续聊或 ACP 不可用 | 可恢复时只有原 ACP 会话收到追问。插件停用、配置缺失或无法恢复时，DSH 默认模型收不到消息，也不会自动生成一份交接会话。 |
| 统一原生「新会话」Hero 与空白会话启动 | 不存在独立 `acp-sessions` 面板、侧栏「新 ACP 会话」入口、收起态快捷新建按钮或 `acp.session.new` 快捷键；原生 `conversation.hero.agentPreset` 菜单分为「DSH 预设」与「ACP 智能体」，切换模式后直接保留原生 `FishLogo`、背景、工作区/Worktree 选择器与 Lexical `DraftEditor`；首条消息继承空白会话的工作区与有效 `cwd`（含 Worktree 检出路径）：无存活 `Agent` 时原位接管同一 `sessionId`，已被存活原生 `Agent` 持有时新建 ACP 归属的原生 V4 `Session` 并平滑切换 `main.conversation`（原 `0` 回合空白会话保持干净，「由 DSH 接管」后新 `Agent` 从 `lastTurn === N` 续聊且无重复 `turn: 1`）；点击中控台预加载行直达原生 Hero |
| 创建首轮对话、两段式停止与跨会话隔离 | 缺失或空白 `initialPrompt`（且无附件）的 `create` 请求被拒绝且不留记录。携带合法附件时允许空文本创建。发送首条消息后原位进入运行态并显示可取消的启动状态。运行期首次点停止发 `session/cancel`，未收敛时可二次点击强制停止进程。A 会话发送或启动不阻塞 B 会话。空闲会话保持中性状态点。 |
| 追问保存与恢复 | 页面刷新、切换窗口或重启后，已确认的待发追问仍在原会话。入队失败不清空草稿或释放附件，迟到的成功回执不覆盖新输入。多窗口不会重复出队。发送结果未知的消息等待用户核对历史，强制接管失败保留原队列。 |
| 在原生 Hero 显式预加载或自动预加载 ACP 客户端并配置模型与权限 | `conversation.hero.options` 在未加载态提供预加载芯片；当配置档启用 `autoLoad: true` 时，在主视图原生 Hero 选中该配置档（工作区默认项已就绪、`cwd` 非空且尚无匹配暂存客户端）即自动触发一次 `stage`，手动取消/关闭、启动失败或进程退出/休眠后不循环重试，切离再切回、切换至其他 `autoLoad` 配置档、改变 `cwd` 或新建空白会话时重新触发，非主视图与首条消息提交中不触发；拉起暂存进程后（不产生空白对话记录）原生 `InputBar` 呈现该 agent 广告的权限/模式、合并模型+推理档位及附加配置选择器并可通过 `stage_config` 实时切换，同时显示刷新图标（「关闭当前客户端」）；同一空白会话切回「DSH 预设」保留已预加载的 `staged` 客户端，点击刷新图标、切换 profile 或在非 `autoLoad` 下改变 `cwd` 时关闭暂存客户端并恢复预加载芯片；在已加载态发送首条消息通过 `stagedId` 直接复用该进程且保留所选配置；过期的 `stagedId` 被严格拒绝不静默回退默认配置 |
| 嵌入原生 `InputBar`、键盘保护、`conversation.blocks` 与多模态附件 | ACP 托管期间原生 `InputBar` 与 Lexical `DraftEditor` 持续可用，portaled `[data-acp-primary]` 固定在 `.trailing` 最右侧，遵循单一主蓝色按钮姿态（空/只读/`cancelling` 显示停止或红色强制停止；输入时显示发送/排队/插话，仅提交在途时并列显示停止与原生圆弧加载图标）；活跃提交走 `SessionInputShell.submit()`（冻结编辑器、裁定斜杠命令、展开引用/引用块、`retainSuffixOf` 清稿，失败只弹单条 `InputBar` `Toast`）；修饰键按住时 `aria-label` 保持固定且仅在可插话纯消息草稿设置 `aria-busy="false"`，兼容 `dsh-composer-queue-indicator`，支持插话时 `Cmd/Ctrl+Click` 互补发送；`Enter` / `Cmd+Enter` 正确避让中文输入法组字（含 10ms `compositionend` 保护）、触发菜单与已认领斜杠命令；`ctx.conversation.{sendSession,send,cancel}` 透明路由外部编程调用并在卸载时还原；配置档或远端编号缺失、进程退出后无法恢复或恢复失败时写入原生 `conversation.blocks` 只读锁且不误清其他插件的锁；图片附件仅在 `promptCapabilities.image: true` 时经 `admitPromptContent` 写入 V4 图片块，否则明确报错并保留草稿；文件附件在支持 `embeddedContext` 且具备 URI/路径时发 `resource_link`，否则回退文本 |
| 发送首条消息时的转场（可选 `firstMessageMotion`） | 服务存在时，消息被接受后原生输入框从原位飞向对话中的首条消息，消息落定后保持可见。服务缺失、版本不符、调用抛错或系统减少动态效果时直接打开会话。创建失败时保留草稿且没有动画。会话未能打开时撤销动画。启停插件对下一条消息生效，无需刷新。 |
| 在 Hero 解析默认模式、保持空白会话状态、切换工作区及离线配置模型/档位 | 新空白会话按「显式聚焦/调用 > 工作区 `defaultMode` > 全局 `defaultMode`（`native`/`acp`/`last`，默认 `native`）」解析；ACP 配置档按「工作区 `acpProfileId` > `defaultMode === 'last'` 时的 `lastExecutor.profileId` > 全局 `defaultProfileId` > 首个启用项」解析；同一空白 `sessionId` 在标签切换和浏览其他会话往返后保留模式、智能体与临时选项；Hero 工作区芯片切换将当前选择与临时选项迁至目标空白会话，而侧栏新建会话使用目标工作区默认项；离线 Hero 可直接基于 `observed_options`/`observed_catalog` 与 `preferences` 渲染选择器，模型/档位按配置档持久化，权限模式与其他选项仅通过 `preferredOptions` 作用于当前空白会话而不覆盖 `observed_options` 基线；遇旧值失效记诊断跳过并清理失效记忆，插件设置显式修改默认模型或档位时清理对应记忆 |
| 交互式权限请求（`ask`/`allow`/`reject`）与提问收起恢复 | `ask` 下两处入口按来源会话和请求标识提交，重复点击只发送一次，撤回后失效，失败可重试。无中控台时仅在待审批或未收起提问期间临时接管 `conversation.composer`：标准 2/4 选项审批走原生 `conversation.approval.card`（携带 `dshCallId`），其余选项回退 `AcpApprovalDock`；`AcpQuestionDock` 收起后恢复原生 `InputBar` 并在 `conversation.input.dock` 显示恢复条。已结算请求在对话流显示可展开回执。`allow`/`reject` 按策略自动选择 `allow_once`/`reject_once`（回退 `*_always`），取消或关闭时挂起请求结算为 `cancelled`。 |
| 计划进度与上下文用量复用 | 计划进度由原生 `TodoPanel` 渲染 `todo/write` 事件（不再渲染 `AcpPlanDock`）；上下文占用始终由原生 `ContextMeter` 渲染，Host 按当轮 `usage_update.used` 拆分多步 `PromptResponse.usage` 并记录 `releasedPressureTokens`，Client 在 ACP 托管及接管后首轮原生结算前同步 `usage_update`（叠加 surface delta 与原生窗口）至 `contextPressure` 投影 |
| 调整原生会话细节与列宽 | 普通会话与 ACP 实时遵循同一套 `ui-chat` 偏好和列宽。切换展示模式时，分组、实时详情与推理预览同步变化，已手动展开的内容保留。选择下次输入时收起，最新完成轮次保持展开至下一次发送。完全展开模式始终平铺。工具行可见差异统计与非零退出码，轮末可复制回复、查看时间与用量。 |
| 运行中继续输入追问、插话发送与停止 | 运行期按 `Enter` 或点击入队按钮将追问收入 `AcpQueueDock`（单条无标题栏并带队列图标，2 条及以上默认折叠且在编辑/恢复/`review`/`blocked` 时保持展开；附件芯片使用 `FileTypeIcon`，正文优先经 `conversation.user.text` 渲染；按钮顺序 `[编辑, 删除, 发送/插话]`、编辑态 `[保存, 取消]`；不可用插话按钮保持禁用且无 `data-acp-queue-steer` 并带 `steerUnsupported`/`steerBlockedInteraction`/`queue.steer.unavailable` 提示）；入队在途渲染 `data-submission-echo` 乐观行，SSE `awaitingDetail` 期间保持既有行挂载并锁定不闪烁；正常 `end_turn` 空闲竞态（队列空且无交互/冲突/取消/归档/交接）时 `enqueue` 无缝回退为 `session/prompt` 且不写 `queued_prompts`，异常 `stopReason`、非空队列或接收方变化仍返回 `409`（`queue-changed`）；宿主在回合正常结束时自动发送队首，停止或异常结束保留队列。发送前写入失败时保留消息并显示原因。当 agent 在 `initialize` 顶层声明 `_meta.steering.supported: true` 时（不误读 `agentCapabilities._meta`），运行中按 `ui-conversation.busyEnter` 与 `Cmd/Ctrl+Enter` 互补切换排队和插话。空草稿 `Cmd/Ctrl+Enter` 与队列项插话按钮可经 `_session/steering`（带 `idleBehavior: 'promptRequired'`）直接注入当前轮。成功注入封口前序流式回复、内联渲染插话气泡且该轮不可折叠，竞态收敛回 `idle` 自动回退标准 `session/prompt`，阻塞拒绝返回 `409` 并保留草稿或队列项与 `Toast`。 |
| 交互式输入草稿遇到发送失败 | 保留当前对话输入框文本并弹出原生 `Toast` 错误提示（不因后台列表刷新而提前消失）；切走再切回同一对话仍保留原草稿 |
| 合并模型与推理档位选择及上下文占用环 | 输入栏以单个带 `IconDataOutlineRegular` 的按钮呈现当前模型与 caption 推理档位，点开支持两级钻取与超 4 项模型搜索；`usage.used` 与 `usage.size` 有效时通过原生 `ContextMeter` 准确展示当前窗口占用百分比（不混入多步累计计费总量） |
| 交互式输入栏语音输入（可选 `remote.speech`） | 未挂载 `remote.speech` 时不渲染麦克风。已挂载时在 Hero 与活跃对话输入栏提供麦克风按钮，未就绪可跳转语音 Bundle 详情页。语音控件只在输入卡片内的工具行原位展开，切换时输入框位置保持稳定。已有对话的底栏在请求麦克风、录音、转写和等待确认期间持续显示进程状态，并按会话上报的有效数据更新上下文占用环。转写完成后草稿未变则按智能空格规则直接插入光标处，草稿被编辑则转为手动点击「插入」防覆盖，转写瞬时失败保留内存录音支持一键重试 |
| 新建页与已有会话的口述润色 | 两处输入框都能润色听写段和选中的文字，润色、原位对照与失效规则见[共享听写设计](https://github.com/miorin-chan/dsh-voice-dictation/blob/main/DESIGN.md)。发送、入队、插话、切换会话或新建页的工作区和配置档后，迟到的结果不改写草稿。发送失败保留待插入的转写和可重试的录音。 |
| 输入框本地术语校对 | 未启用语音输入时也可在工具栏打开建议，查看来源、逐项处理及批量应用。校对只作用于当前工作区和草稿。输入法组字期间、已切换会话或文字发生变化时，旧建议不能覆盖当前输入。 |
| 停用插件 | `ask_acp`、所有 provider、Hero/输入区槽位注册、`ctx.conversation` 包装、本插件写入的 `conversation.blocks` 锁与注入样式一并移除；原生 `AgentPresetSeat` 与 DSH 原有工具不受影响 |
| 独立启用 ACP 或与常驻、归档插件组合使用 | 任意加载顺序下只有一份侧栏会话列表与一个原生「新会话」入口。停用中控台后，用户仍可查找、打开和管理全部 ACP 会话。中控台启用时只将存活的 ACP 进程计入各来源总数，标题栏无多余 ACP 专属控件。 |
| 协议握手、超时取消与启动期入站请求 | `initialize` 声明 `clientCapabilities.session.configOptions.boolean: {}` 并解析 `agentCapabilities.promptCapabilities`；出站 RPC 超时发出 `$/cancel_request` 并清理 `pending`；`session/resume` 始终发送 `mcpServers`（含 `[]`）；启动期入站 `elicitation/create` 与 `session/request_permission` 直接拒答/取消而非返回 `-32601` |
| 结构化提问 schema 校验 | 空 `properties` 仍按 `empty-confirm` 渲染；未知非空属性类型或缺少选择项约束的数组以 `unsupported-property` 拒答；畸形 schema 返回 `-32602`（`bad-schema`） |
| 延迟 `acp_tool` 发布、多方言映射与专属视图 | 初始参数为空的 `pending` 工具推迟至 `tool_call_update`、`elicitation/create` 或回合收尾补齐参数与语义后发布；`update_steps`、`TodoWrite`、`update_plan` 等归一为原生 `todo_write`（`tool/call` 先于 `todo/write` 且相邻相同快照去重），补齐多方言参数键名与 `read` 的 `totalLines`；客户端 `tool.call.toolview`（`key: 'acp_tool'`）覆盖全部 10 种 `ToolKind`、8 语标题、`update_focus` 降噪、MCP 名称美化、`locations` 跳转、`meta.diffs` 与去壳输入/输出；`contentBlockText` 将 `resource`、`resource_link` 与媒体 `ContentBlock` 投影为可读文本 |
| 接管确认与远端删除提示 | 只有编号有效且智能体明确支持删除时，弹窗才单独用红字和垃圾桶图标提示删除风险。取消、缺少确认、删除目标变化、接管失败或归属保存失败均不发送 `session/delete`。未显示删除提示时，不为删除启动进程。 |
| 确认接管成功后尝试删除 | 仅对已确认的远端编号发送 `session/delete`。空闲会话在断开前复用现有连接，其余在后台尝试，`dispose()` 等待在途请求。即使删除失败，DSH 仍在原对话中续聊，历史完整且无法切回 ACP。 |
| 升级旧版设置 | 详情页无接管或归档删除开关。旧 `acp_settings` 中的 `deleteRemoteOnReleaseOrArchive` 被忽略，其余有效设置保留。手动在基线配置或设置请求中提交该字段时，按未知键拒绝。 |
| 插件详情页图形化运行时设置与智能体管理 | 在插件详情页调整交互式会话开关、单次委派（`ask_acp`）开关（默认关闭；切换即时生效且不中断在途任务或审批）、新会话默认模式（`defaultMode`：`native`/`acp`/`last`，默认 `native`）、全局默认智能体、全局与按智能体的空闲休眠分钟数、委派/交互权限及每个智能体的启用/停用开关，或通过纯数据预设模板、stdio 表单与双向 JSON 定义新增、编辑、恢复默认值和删除 ACP 智能体（保存前展示完整启动命令预览，复制可分享 JSON 自动省略 `env`），保存至 `acp_settings` 并即时热同步至 provider、`ask_acp` 与交互式会话入口（非 ID 改动不重建工具对象；停用/删除后空闲进程休眠、历史会话仍可读并可交由 DSH 接管、新任务被明确拒绝）；旧 `acp_settings` 中残留的 `collapsedNewButton` 静默读取并在下次写入时丢弃；非法值原子拒绝返回 `400`；一键恢复默认清除所有覆写并回到 `cordis.patch.yml` 基线；8 语词条均以 `locale/*.json` 为单一来源，详情页设置面板与 `settings` 词条通过 `client.settings.js` 按需加载，启动主包 `client.js` 裁剪宿主专用 `meta` 键并压缩内置 CSS/JS |
| 按 profile 保活与 `detach` 收尾 | A profile 设 `idleTimeoutMs: 0`（基线或详情页覆写）时保持常驻不休眠，同进程内未覆写的 B profile 仍按全局超时休眠；`teardownMode: 'detach'` 在正常休眠、`disconnect` 与 `dispose` 时仅关闭 `stdin` 等待桥接退出而不调 `child.terminate()`、不抛 `AcpCleanupError`，而强制停止 `cancel(id, true)` 与单次委派超时仍升级终止失控桥接子进程 |
| 自主唤醒轮次（`source.acpWake`） | 已连接的 ACP 子进程在 `idle` 主动推送输出时，原生 V4 `user/message`（`source.acpWake`）开启独立轮次。审批、停止与追问规则保持一致，前端渲染紧凑唤醒头。 |
| Host/Client 伴侣服务 | `acpSessions` 提供会话状态、待审批订阅与执行归属查询，不暴露扩展帧、代发或回合注入接口。`acpActiveSession` 报告 `panelActive: false`，随主视图、会话切换与 Hero 选择同步快照，停用时清理。 |

## 不在范围内

- 为单次委派直接挂载交互式会话的人工审批卡片，或在父会话完整重放子 agent 的工具输入输出。
- 在 DSH 全局模型选择器中展示 ACP 模型。
- 为子进程提供操作系统沙箱。
- 将多会话内部 token 计费接入 DSH 主账户计费（仅透传 agent 上报的 `usage_update` 只读指标）。
