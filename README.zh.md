# ACP 外部智能体

[English](README.md)

基于同一套 ACP v1 协议内核同时提供两种外部 [ACP](https://agentclientprotocol.com) agent 使用方式：

1. **单次委派（`ask_acp` 工具）**，支持按 profile 与运行时配置模型及推理等级。
2. **交互式多轮 ACP 会话**，直接在 DSH 原生「新会话」Hero 与原生会话（`session-<uuid>`）内运行。

单次委派默认在子 agent 启动后立即返回，答案稍后以完成通知到达。
权限策略为「拒绝」或「放行」时，可用 `wait: true` 同步获取答案。

交互式对话直接从 DSH 原生「新会话」Hero 发起，继承空白会话的工作区与有效工作目录（含 Git Worktree 检出路径）：
无存活 `Agent` 的空白会话原位接管，已被存活原生 `Agent` 持有的空白会话则新建 ACP 归属的原生 V4 `Session` 并平滑切换，
使原 `0` 回合空白会话保持干净，且「由 DSH 接管」会以 `lastTurn === N` 激活全新的原生 `Agent`。
对话实时流式写入无损、符合 V4 约束的结构化事件，直接复用 DSH 原生「新会话」Hero、Lexical `InputBar`、
`TodoPanel`、`ContextMeter`、工具卡片、右栏本地文件预览、全文搜索、置顶与归档。
插件在 `acp_session` v2 中分开保存会话绑定、配置偏好和待发追问，在中控台管理活跃进程与审批，
并在 ACP 托管期间向原生输入栏嵌入所需控制项。
确认「由 DSH 接管」后可在原对话中续聊，无需搬运或复制历史。
停用插件后，已落盘的原生会话历史依然可以直接查阅。

DSH 已有官方的一次性 ACP 子代理后端 `@deepseek-ai/dsh-subagent-acp`。
本插件保留一次性执行模型和它「先关 stdin、再逐级终止」的收尾方式，补上官方后端刻意省略的部分：一个工具覆盖多个厂商，
以及通过 `session/set_config_option` 在运行时选模型、按 profile 设置模型与 effort 默认值。

## 依赖

- 至少一个已安装并登录的 ACP agent，
  例如 `npx -y @agentclientprotocol/codex-acp` 或 `npx -y @agentclientprotocol/claude-agent-acp`。
- 使用 npm 预设时，宿主的 `PATH` 需要能找到 Node.js 和 npm。
  当前 Claude 适配器要求 Node.js 22 或更高版本。

Windows 上保留 `npx` 或 `npm` 命令即可，插件会通过 `node.exe` 启动已安装的 npm CLI。
自定义配置也支持 npm 为 Node 脚本和原生程序生成的标准 `.cmd` 启动器，包括显式指定的项目 `node_modules/.bin` 路径。
参数逐项传递。其他批处理包装请直接改填可执行程序，或使用 `node.exe` 并把脚本路径放在首个参数。
空参数和多行参数请用 JSON 编辑。

子 agent 以当前用户身份运行，本插件不为它提供沙箱，DSH 的权限预设也不会约束它。

## 安装

从源码安装时，在插件目录先构建共享交互组件和听写库，再安装插件依赖。
打包后的插件已包含这些组件。

```sh
pnpm --dir ../../packages/dsh-interaction-ui install --frozen-lockfile
pnpm --dir ../../packages/dsh-interaction-ui run build
pnpm --dir ../../packages/dsh-voice-dictation install --frozen-lockfile
pnpm --dir ../../packages/dsh-voice-dictation run build
pnpm install --frozen-lockfile
```

然后在 **插件 → 添加插件** 中选择本目录，或把目录交给 `plugin_manager` 的 `install_bundle`。
插件显示为 **ACP 外部智能体**；在插件列表中停用后，工具与所有 provider 一起移除。

插件在 `cordis.patch.yml` 中默认带三个 profile（Codex、Claude Code、Antigravity）及其首选模式。
没有安装对应 CLI 时删除或调整那一项：

```yaml
profiles:
  - id: codex
    label: Codex
    command: npx
    args: ['-y', '@agentclientprotocol/codex-acp']
    permission: reject
    presetMode: agent
  - id: claude
    label: Claude Code
    command: npx
    args: ['-y', '@agentclientprotocol/claude-agent-acp']
    permission: reject
    presetMode: auto
  - id: antigravity
    label: Antigravity
    command: agy
    args: [acp]
    permission: reject
    presetMode: auto
```

新建会话时，Codex 按 `agent`、`workspace-write`、`read-only` 的顺序选择智能体提供的模式。
Claude Code 和 Antigravity 首选 `auto`，不可用时改用 `default`。
发生切换时，会话或 `ask_acp` 结果会提示实际采用的模式。
如果这些模式都不可用，插件会在发送首条消息前停止。
显式填写的 `sessionOptions.mode` 始终优先且必须受支持，已有配置也遵循此规则。
要让已有配置采用预设策略，请移除 `sessionOptions.mode`，在配置档顶层填写相应的 `presetMode`。

`permission: reject` 只处理子 agent 主动发给本插件的 `session/request_permission` 请求，它不是沙箱，
也不能约束自治会话模式（例如 Claude Code 与 Antigravity 的 `mode: auto`，或 Codex 在自身沙箱内运行的 `mode: agent`）：
当子 agent 在自身模式策略内直接执行操作而不发送权限请求时，`permission: reject` 不会生效。
若改为 `permission: allow`，则所有收到的权限请求都会自动放行，且子进程始终以当前用户身份运行。

## 插件详情页图形化运行时设置与智能体管理

在 **插件 → ACP 外部智能体** 中无需编辑 YAML 或重启 DSH 即可管理宿主设置与 ACP 智能体，
修改立即生效且不中断运行中的 ACP 轮次：

- 设置新空白会话的**新会话默认模式**（**DSH 预设** / **ACP 智能体** / **上次使用的模式**，
  默认 **DSH 预设**）与**默认智能体**。
- 实时开关交互式多轮会话（`sessions`，默认开启）与单次委派工具 `ask_acp`（`delegation`，
  默认关闭；关闭后隐藏工具，不中断运行中的任务和审批）。
- 配置经 ACP 额外传递给所有外部智能体的全局 `mcpServers`（`stdio`、`http`、
  `sse` JSON 数组）；单智能体条目按 `name` 原位覆盖。
  各 CLI 自身已配置的 MCP 仍会照常加载且不在此处显示，无需重复填写，否则部分智能体（如 `agy acp`）会挂载重复实例。
- 以分钟为单位设置全局可恢复会话的空闲休眠时长（`0`–`1440`，`0` 表示关闭自动休眠），
  并支持按智能体单独覆写空闲休眠时长（例如将常驻型设为 `0` 常驻，其余照常休眠）。
- 按智能体开关「选中时自动加载客户端」（`autoLoad`，默认关闭），
  开启后在新会话 Hero 选中该智能体时自动预加载客户端（偏离基线时支持一键重置）。
- 按智能体独立启用或停用（`enabled` 开关），停用后立即从 `ask_acp` 与新建会话选择器隐藏，同时保留配置与历史会话。
- 从内置纯数据模板（Codex、Claude Code、Antigravity、OpenCode）预填，
  或通过**表单（stdio 命令，含无损布尔/字符串 `sessionOptions` 与单智能体 `mcpServers`）**与**JSON 定义** 新增、
  编辑、恢复默认或删除 ACP 智能体定义。
  保存前展示完整启动命令与 MCP 摘要预览，复制可分享 JSON 时自动省略 `env` 与所有 MCP `env`/`headers` 值。
- 分别设置单次委派与交互式会话的权限，选项均为「拒绝 / 询问 / 放行」。
  单次委派询问主智能体，交互式会话询问你。
- 单独或一键重置宿主覆写项，回到 `cordis.patch.yml` 基线配置。

宿主覆写与自定义智能体定义持久化在独立 `acp_settings` storage domain 中，
通过同源鉴权路由 `GET` / `POST /api/acp-agents/settings` 读写；`cordis.patch.yml` 仍可作为初始基线配置使用。

如果曾在 `cordis.patch.yml` 中手动设置 `deleteRemoteOnReleaseOrArchive`，升级时请移除该项。
插件会拒绝含此键的配置。读取详情页保存的旧设置时，插件会自动忽略该项，保留其余有效设置。

## 配置 profile

在 profile 的 `cordis.patch.yml` 中加一条按 id 覆盖的配置，或在安装前编辑 bundle 行：

```yaml
- id: dsh-acp-agents
  name: '@miorin/dsh-acp-agents'
  config:
    toolName: ask_acp
    profiles:
      - id: codex
        label: Codex
        command: npx
        args: ['-y', '@agentclientprotocol/codex-acp']
        permission: reject
        effort: high
        presetMode: agent
      - id: claude
        label: Claude Code
        command: npx
        args: ['-y', '@agentclientprotocol/claude-agent-acp']
        permission: reject
        presetMode: auto
      - id: antigravity
        label: Antigravity
        command: agy
        args: [acp]
        permission: reject
        presetMode: auto
```

| 字段 | 含义 |
| --- | --- |
| `id` | 工具枚举值与 provider 后缀。使用小写字母、数字、连字符。 |
| `command`、`args`、`env` | 子进程的精确启动方式；`env` 叠加在已清洗的父进程环境上。 |
| `permission` | 单次委派的权限策略。`reject`（默认）自动拒绝，`ask` 交给发起委派的主智能体逐次判断，`allow` 自动放行。自动策略优先选择 `*_once`，其次为 `*_always`，均无则取消请求。 |
| `sessionPermission` | 交互式多轮 ACP 会话的权限策略：`ask`（默认，渲染交互式权限卡片人工审批）、`allow` 或 `reject`。自动策略优先 `*_once` 并回退 `*_always`（均无时返回 `cancelled`）；仅传 `toolCallId` 的权限请求会自动复用缓存的 `tool_call` 上下文，并支持 `$/cancel_request` 以 `-32800` 撤回在途审批或提问。 |
| `model`、`effort` | 在 agent 暴露 ACP 会话配置项时应用的默认值。 |
| `presetMode` | 可选，新建会话的首选模式（`agent` 或 `auto`）。同时省略此字段和 `sessionOptions.mode` 时沿用智能体自身模式。 |
| `sessionOptions` | 按 id 应用的其它 ACP 会话配置项，支持非空字符串或布尔值（例如 `{ mode: auto, fast: true }`；布尔值会携带 `type: 'boolean'`，并兼容顶层 `modes` 与 `session/set_mode`）；静态 `sessionOptions` 拒绝空字符串或纯空白，agent 没有广告该 id 时启动失败并列出可用 id。 |
| `mcpServers` | 可选，按智能体配置的 MCP 服务器（`stdio`、`http`、`sse`；`env` 与 `headers` 均支持对象或 `{ name, value }[]`）。按 `name` 与全局 `mcpServers` 合并并原位覆盖，不会暴露给 `ask_acp` 模型参数。 |
| `modelConfigId`、`effortConfigId` | 自动按 category/id 发现不适用时，显式指定的配置项 id。 |
| `timeoutMs` | 可选，每个 profile 的取消预算（毫秒）；省略时沿用插件 `timeoutMs`（默认不限时），设为 `0` 可关闭继承的插件时限。 |
| `idleTimeoutMs` | 可选，按 profile 覆写可恢复（`session/resume` 或 `session/load`）交互式会话的空闲自动休眠时长（毫秒，`0`–`2147483647`）；`0` 表示该 profile 禁用空闲休眠，省略时继承全局 `sessionIdleTimeoutMs`。 |
| `teardownMode` | 可选，子进程收尾策略：`kill`（默认，EOF 优先并在超时后升级强杀）或 `detach`（适用于附着到外部常驻守护进程的 stdio 桥接器：正常休眠、`disconnect` 与插件 `dispose` 时仅关闭 `stdin` 等待桥接退出而不调用 `terminate()`，但界面二次强制停止 `cancel(id, true)` 与单次委派超时仍会终止失控子进程）。 |
| `autoLoad` | 可选布尔值（默认 `false`）。设为 `true` 时，在主视图原生「新会话」Hero 选中该配置档且工作目录非空时自动预加载（`stage`）一次 ACP 客户端；手动取消、关闭、加载失败或进程退出后不循环重试。 |

插件级字段：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `toolName` | `ask_acp` | 模型可见的工具名。 |
| `maxDepth` | `1` | 最大委派深度。`0` 表示不注册该工具。 |
| `timeoutMs` | 无（不限时） | 可选，委派任务的默认取消预算（毫秒）；省略或设为 `0` 不限时。 |
| `maxOutputChars` | 100000 | 委派最终答案保留的 Unicode 码点数上限。 |
| `delegation` | `false` | 是否向模型注册 `ask_acp` 单次委派工具。关闭时仍保留 `acp:<id>` provider，且不中断已启动的委派任务和待处理审批。 |
| `sessions` | `true` | 在宿主提供 `connection` / `layout` 服务时是否启用交互式多轮 ACP 会话路由与面板。 |
| `mcpServers` | `[]` | 可选，全局 MCP 服务器配置（`stdio`、`http`、`sse`），转发至所有外部 ACP 智能体并可按 `name` 在 profile 覆写；agent 缺少 `mcpCapabilities.http` 或 `mcpCapabilities.sse` 时明确报错。 |
| `defaultCwd` | 工作区默认目录 | 可选，新建交互式 ACP 会话时的默认工作目录。 |
| `sessionTimeoutMs` | `profile.timeoutMs` 或不限时 | 可选，交互式 ACP 会话单轮 prompt 的超时预算（毫秒）；省略或设为 `0` 不限时（`0` 覆盖 `profile.timeoutMs`）。 |
| `sessionIdleTimeoutMs` | 15 分钟 | 可选，支持 `session/resume` 或 `session/load` 的交互式会话空闲自动休眠时长（毫秒）；设为 `0` 关闭自动休眠。 |
| `disposeEofGraceMs` | 6000 | 强制终止前的退出宽限。取消时，在这段时间内先应答在途权限请求，再关闭 stdin 等待退出。 |
| `disposeGraceMs` | 3000 | 逐级终止与等待进程范围静默的上限。 |

## 使用

`ask_acp` 默认关闭。先在 **插件 → ACP 外部智能体** 中打开 **单次委派（`ask_acp`）**，
或在 `cordis.patch.yml` 中设置 `delegation: true`。
开启后，父会话模型调用一个工具。默认在子 agent 启动后立即返回：

```text
ask_acp({
  profile: "codex",
  title: "检查模块的并发行为",
  model: "gpt-5.4",
  effort: "high",
  prompt: "Review this module for race conditions.",
  cwd: ".",
  additionalDirectories: ["../shared"]
})
```

可选参数 `additionalDirectories` 在 agent 声明 `sessionCapabilities.additionalDirectories`
时透传额外工作区根目录（相对路径按 `cwd` 解析）。
显式传入非空目录但 agent 不支持时明确报错；省略时自动继承多根工作区附加目录，遇不支持静默跳过。

结果是 `started` 与子 agent 的名字，答案稍后以完成通知到达。
使用固定策略时，加 `wait: true` 可在同一次调用中拿到最终文本。

选择 `permission: ask` 后，`ask_acp` 始终在后台运行，即使传了 `wait: true`。
子智能体申请权限时，活动区显示「等待主智能体审批」。
主智能体可先核实情况、处理其他任务或直接问你，跨回合答复也可以。
临时工具 `answer_acp_permission` 用 `{}` 列出待办，用 `requestId` 和 `decision`（`reject` 或 `allow_once`）答复一项。
只有明确提供唯一一次性放行选项时才可授权。
请求撤回、子任务结束或插件卸载后，旧编号失效。等待计入已设置的 `timeoutMs`。
直接调用 provider 没有委派工具的答复通道，`ask` 请求会取消。

`title` 可用用户的语言简述任务，最多 80 个字符。
子代理菜单在分配的名字旁显示标题，省略时沿用 `ACP <profile 标签>`。
打开根会话顶部的多智能体菜单，在目录下方找到标题和智能体名字对应的 ACP 卡片。
展开后可查看状态、模型、当前工具、调用次数和耗时。
较早的历史记录可能只有任务标题。任务结束后耗时固定，可回看本会话最近 32 条终态，包括取消、超时和失败。
重载同一插件条目时，正在执行的任务会继续更新历史。
若存储不可用且插件持续停用，最后一项任务结束后，内存中的待写历史保留 30 秒供重载恢复。
DSH 在根会话的菜单中展示该会话直接委派的任务。有目录条目或共享任务时才会出现入口。
首次同步委派（`wait: true`）或启动失败时，工具可能会先在会话中返回答案或错误。

每次委派会在任务末尾自动附加两条约束：工作区内的 git 与构建命令不要请求绕过沙箱（例如 Antigravity 的 `BypassSandbox`）；
权限请求被拒后继续完成可做的部分，并在结尾用文字说明被拒内容和剩余工作。
如果子 agent 仍然以空文本结束，而期间有权限请求被拒，完成结果会带一条诊断，记录被拒次数与观察到的工具调用数，
避免完成通知只剩「没有留下消息」。

默认不设执行时长限制，任务会运行至结束或被主动取消。
显式配置或传入正整数 `timeoutMs` 时，它覆盖启动和 prompt 执行：工具从调用时开始计时，
包括等待 DSH 启动 provider 的时间；直接调用 `acp:<profile>` 时，从进入 provider 开始计时。
两种入口都优先使用 profile 配置，缺省时采用插件配置（`0` 表示关闭继承时限）。
单次工具调用可按需设置、延长、缩短或传 `0` 取消超时预算。
后台 prompt 超时后，父会话的通知会列出实际时限，并附上已收到的文本。
同步等待的预算也包括等待子进程退出的时间。
答案已到达时，若收尾期间先发生超时或调用方取消，工具在清理完成后报告相应错误，并附上答案。
若无法确认托管的子进程已全部退出，同步调用报错，后台通知标记为 `error`。
两种方式都附上清理诊断和已收到的答案。

`model` 与 `effort` 优先于 `sessionOptions` 中相同 id 的设置。
通过 `sessionOptions` 选择模型时，按新模型公布的档位校验 `effort`。
发送 prompt 前，插件用 agent 的最新配置逐项核对所有最终请求值。
选项消失或值被改写时，启动失败并指出对应选项。
`maxDepth` 按调用方真实的委派深度判断，嵌套子代理只在层级允许时看到该工具。

### 交互式 ACP 会话（原生新会话 Hero 与输入栏）

在 ACP 插件设置中选择**新会话默认模式**（**DSH 预设** / **ACP 智能体** / **上次使用的模式**，
默认 **DSH 预设**）与**默认智能体**。
安装工作区默认预设插件后，还可右键工作区，在**默认**菜单中单独指定工作区的**新会话模式**或 **ACP 智能体**。
新空白会话优先采用工作区模式，其次是全局模式（无可用 ACP 智能体时回落为 **DSH 预设**）。
切入或默认进入 ACP 时，智能体依次采用工作区选择、全局设为「上次使用的模式」时记住的智能体、
全局默认智能体、首个启用的智能体，跳过不可用项。
每个空白会话在切换 **DSH 预设** / **ACP 智能体** 标签以及浏览其他会话再返回后，都保留各自选中的模式、智能体与临时选项。
在 Hero 上通过工作区芯片切换工作区会迁出当前空白会话的已选模式、智能体与临时选项；
从侧栏新建会话则按目标工作区自身默认项解析。
不再提供独立的 ACP 主面板、侧栏「新 ACP 会话」入口、收起态快捷新建按钮或 `acp.session.new` 快捷键；
关闭交互式会话或没有启用中的 ACP 智能体时，原生预设选择器自动接管。
交互式对话本身就是 DSH 原生会话（`session-<uuid>`），侧栏搜索、置顶、常驻与归档均直接适用；
在侧栏右键点击会话或按 `Shift+F10` 可打开 ACP 专属生命周期菜单。
旧记录无法唯一匹配工作区时归入未分组，打开历史不会唤醒进程。

中控台按实际存活的受管 ACP 进程计数，预加载、空闲保活和正在停止的进程各占一行。
同一行显示待审批数量。可逐条审阅请求、返回对话或从菜单停止进程。
点击预加载行会直接回到 DSH 原生「新会话」Hero 的 ACP 模式。
进程退出后该行消失，会话仍在侧栏。

- **首条消息启动与配置记忆**。在原生 Hero 选择工作区（或 Git Worktree）与 ACP 智能体，
  也可从选项行预加载客户端先调整设置，或按配置档开启 `autoLoad` 在选中时自动预加载一次（手动取消/关闭、
  启动失败或进程退出后不循环重试，随时可手动点击「加载 ACP 客户端」重试）。
  在同一空白会话切回 **DSH 预设** 时会保留已预加载的客户端；切换智能体、
  点击刷新或在未开启 `autoLoad` 时改变 `cwd` 会关闭它。
  在启动进程前，Hero 会根据此前观测到的选项与模型目录渲染离线选择器：
  模型与推理等级按配置档跨会话记忆（若 agent 广告 `""` 作为有效选项，如「Provider default」，
  交互式偏好会保留 `""`，而静态 `profile.sessionOptions` 仍拒绝空字符串或纯空白），
  权限模式与其他选项仅作用于当前空白会话，不会覆盖观测基线，也不会影响单次委派。
  发送首条消息时继承空白会话的工作区与有效工作目录（含 Worktree 检出路径）：
  无存活 `Agent` 的空白会话原位接管，已被存活原生 `Agent` 持有的空白会话则新建 ACP 归属的
  原生 V4 `Session` 并平滑切换至 `main.conversation`（保留原 `0` 回合空白会话供复用，
  确保「由 DSH 接管」时新 `Agent` 从 `lastTurn === N` 续聊且无重复 `turn: 1`），复用已加载的客户端或启动新进程。
  启用可选的「输入消息转场」插件后，原生输入框会直接移动到首条消息在对话里的位置。
- **模型预设**。启用 [`@miorin/dsh-model-presets`](https://www.npmjs.com/package/@miorin/dsh-model-presets) 后，
  从已加载的智能体或已有会话的模型菜单保存、切换和管理预设。
  每个智能体有自己的列表与最近使用记录。
  在「模型预设」设置页可用已见过的模型和等级编辑组合，无需启动智能体。
  切换或恢复时若智能体不接受原组合，菜单会显示实际配置和原因。
  草稿、附件和队列会保留，重新选好后请再次发送。
  如果智能体已撤掉所有选项，请先确认使用其当前配置。
  停用预设插件仍可手动选择。
- **ACP 审批与结构化提问**。交互式会话在握手中声明 `clientCapabilities.elicitation.form: {}` 与
  `clientCapabilities.session.configOptions.boolean: {}`，并解析 `agentCapabilities.promptCapabilities`（`image`、
  `audio`、`embeddedContext`）。
  单次委派（`ask_acp`）省略表单提问能力并直接拒绝以保持非阻塞，`sessionPermission` 策略也不会自动代答提问。
  未知非空属性类型（及缺少选项约束的数组）以 `unsupported-property` 拒答，
  `empty-confirm` 仅在 `properties` 为空时启用，畸形 schema 返回 JSON-RPC `-32602`（`bad-schema`）；
  启动期收到的入站 `elicitation/create` 与 `session/request_permission` 直接拒答/取消而不返回 `-32601`。
  启用侧栏中控台后，通知停靠在 `conversation.composer.dock`，点击运行项可进入会话，
  点击「ACP 审批」可原地查看命令、变更和所有权限选项，点击「待回答」可原地填写单选、多选、自定义文本、
  数值或确认框而不干扰主输入框草稿；点击面板里的会话名可跳转到来源会话，按 Esc 或点击面板外部只收起面板。
  停用中控台后，仅在待审批或未收起待回答提问期间临时接管 `conversation.composer`：标准 2 选项（`allow_once`、
  `reject_once`）与 4 选项记住审批优先渲染原生 `conversation.approval.card`（关联 `dshCallId`），
  其余非标准选项组合回退 `AcpApprovalDock`；收起 `AcpQuestionDock` 后恢复原生 `InputBar`，
  并在 `conversation.input.dock` 展示恢复条。
  已回答的提问会以标准 `ask_user_question` 事件写入原生会话日志，直接复用 DSH 内置问答卡片展示。
- **嵌入原生输入栏、附件、TodoPanel 与 ContextMeter**：ACP 会话全程保留 DSH 原生 `InputBar` 与 Lexical `DraftEditor`，
  经 `conversation.input.*` 注入模式、配置、预加载、接管与带搜索的两级 `Model + 推理等级` 选择器，
  并将发送/排队/插话/停止按钮 portal 到 `.trailing` 最右侧，展开语音输入也不会位移。
  活跃会话提交统一走原生 `SessionInputShell.submit()`，复用编辑器冻结、斜杠命令裁定、
  引用/引用块展开与保留后缀清稿，失败时由原生 `InputBar` 弹出单条错误 `Toast`。
  运行中采用与原生 `InputBar` 一致的单一主蓝色按钮姿态（空/只读/`cancelling` 显示停止或红色强制停止；
  输入时显示发送/排队/插话，仅追问提交在途时在圆弧加载图标旁并列显示停止按钮），
  按住修饰键时保持 `aria-label` 固定且仅在可插话纯消息草稿设置 `aria-busy="false"`，
  兼容 `dsh-composer-queue-indicator`（支持插话时 `Cmd/Ctrl+Click` 也直接按互补模式发送）。
  完整规格见 [DESIGN.md](DESIGN.md)。
  `Enter` 与 `Cmd/Ctrl+Enter` 完整避让中文输入法组字（含 10ms `compositionend` 保护）、触发菜单与已认领的斜杠命令。
  图片附件（PNG/JPEG/WebP/GIF）在智能体声明 `promptCapabilities.image` 时编码写入原生 V4 图片块，
  未声明支持或单张超过 22 MB 时明确报错并保留草稿。
  普通文件在支持 `embeddedContext` 且有可用路径或 URI 时发送 `resource_link`，否则发送文字说明。
  缺少位置和摘要时，智能体可能只收到文件名。
  配置档或远端编号缺失、进程退出后无法恢复或恢复失败时写入原生 `conversation.blocks` 只读锁，
  并经薄包装路由 `ctx.conversation.{sendSession,send,cancel}`（卸载时还原）。
  计划进度直接由原生 `TodoPanel` 渲染 `todo/write`（移除 `AcpPlanDock`）；上下文占用始终由原生 `ContextMeter` 渲染：
  Host 按当轮 `usage_update.used` 将多步累计 `PromptResponse.usage` 拆至 `assistant/attempt` 与 `assistant/message`，
  Client 在 ACP 托管期间将实时 `usage_update`（`used / size`）同步到 `contextPressure` 投影，接管或卸载时恢复原生投影。
  `NativeSessionBridge` 会推迟参数为空的 `pending` 工具发布，直至 `tool_call_update`、
  `elicitation/create` 或回合收尾补齐参数（识别 `ToolCall.name` 与可选 `_meta` 提示），
  将步骤/待办、补丁、代码执行、网页搜索、文件匹配、技能、子智能体、
  计划提交及多方言文件/编辑/命令调用映射到 DSH 原生工具卡片（并确保 `todo/write` 晚于 `tool/call`）；
  未映射调用由客户端注册的 `tool.call.toolview`（`key: 'acp_tool'`）专属视图覆盖全部 10 种标准 `ToolKind`、
  8 语标题、`update_focus` 单行降噪、MCP 名称美化、`locations` 跳转、`meta.diffs` 与去壳输入/输出。
  `contentBlockText` 会将 `resource`、`resource_link` 与媒体 `ContentBlock` 投影为可读文本。
  追问队列与只读接管横幅停靠在 `conversation.input.dock`，并实时同步 `ui-chat` 会话细节偏好（`transcriptView`、
  `collapseTiming`、`foldedReplies`）、`ui-conversation` `busyEnter` 与对话列宽。
- **语音输入**。启用 DSH 语音输入后，新建页和已有会话都能点麦克风听写。
  转写期间改过草稿时，点「插入」将结果放到当前光标处。
  「口述润色」可用选定的模型自动或按需整理本次听写。
  手动润色后，输入框原位标出改动。点击某处可单独换回旧词，点弯箭头切换整段，点对勾收起。
  麦克风旁的对照按钮可再次打开并注明所用模型，圆点提示值得核对的变化。
  失败时同一按钮用于重试。选中文本框里的文字也会出现润色按钮，点击后只发送选中部分。
  在这一段前后继续写，仍能定位时就能换回。
  手改本段、发送、切换会话或重新录音后，旧操作消失。
- **本地术语校对**。启用「草稿术语校对」后，工具栏会显示建议数量。
  点开后可在原句里点击建议切换写法，逐处采用或一次应用所选改动。
  键入和粘贴的文字也能校对，无需麦克风。
- **排队追问**。宿主保存正文、图片及普通文件的引用信息后才确认入队，保存失败会保留草稿。
  入队请求在途时队列区立即展示乐观回显行（`data-submission-echo`），SSE 分帧更新期间保持既有行挂载并锁定不闪烁。
  队列区对齐原生 `QueueDock`：单条无标题栏并带队列图标，2 条及以上默认折叠为计数标题栏（编辑、
  恢复或含待核对行时保持展开），附件芯片使用 `FileTypeIcon`，正文优先经 `conversation.user.text` 渲染，
  操作按钮顺序为 `[编辑, 删除, 发送/插话]`（编辑态 `[保存, 取消]`）。
  当前回合正常结束且智能体仍连接时，宿主会按顺序发往原会话；
  正常 `end_turn` 刚收敛回空闲（队列为空且无阻塞项）的入队竞态会无缝回退为 `session/prompt` 而不写入 `queued_prompts`，
  异常结束、非空队列或接收方变化仍返回 `409`。
  刷新或关闭页面不影响发送。停止、异常结束、归档或重启后，打开原对话即可核对、编辑或移除待发内容。
  如提示「发送结果未知」，请先核对对话历史，再逐条决定重发或移除。
  自动发送遇到这类消息就会暂停，核对处理完才能批量插话。
- **运行中插话发送（`_session/steering`）**。当外部 ACP agent 在 `initialize` 顶层声明
  `_meta.steering.supported: true`（如支持 steering 的 `codex-acp` 与 `claude-agent-acp`）时，
  运行中支持按 DSH 原生 `busyEnter` 设置与 `Cmd/Ctrl+Enter` 在「排队发送」与「插话发送」之间互补切换，
  也支持在追问队列中单条插话或空输入框按 `Cmd/Ctrl+Enter` 顺序插话全部排队消息；
  请求携带 `idleBehavior: 'promptRequired'`，遇回合刚好结束的竞态由 Host 自动无缝回退为标准 `session/prompt`；
  智能体未声明支持插话、等待审批或回答、后台回合没有可插话的请求时，只允许排队，队列中的插话按钮保持可见并禁用，
  悬停提示不可用原因。
- **归档与续聊**。在 DSH 侧栏归档对话，ACP 插件没有单独的对话删除入口。
  归档只断开本地进程，保留对话历史、远端会话编号和已知能力，不请求删除远端会话。
  归档中止当前回合或唤醒时，排队追问会暂停。取消归档即可查看本地历史，无需启动智能体。
  发送消息、唤醒进程或修改会话配置时，插件才用原编号恢复上下文。
  优先使用 `session/resume`，仅在智能体未声明该能力且支持 `session/load` 时使用后者。
  插件过滤重复回放，始终发送 `mcpServers`（含空数组 `[]`）。
  旧记录缺少远端编号、上下文随进程退出而丢失或远端会话过期，都可能导致恢复失败。
  无法恢复时，界面会说明原因并保留只读历史和草稿。
  插件不会用 `session/new` 接续旧历史。若会话菜单仍提供**立即唤醒进程**，可用它重试恢复。
  可选择**由 DSH 接管**继续对话，也可另开新会话。
- **断开与接入外部会话**。出站 RPC 超时发出 `$/cancel_request` 并清理 `pending` 条目。
  非强制断开或休眠时，若智能体支持则发送限时 `session/close`。
  `GET /api/acp-agents/sessions/external` 与 `acpSessions` 伴侣服务提供 `listExternalSessions`（`session/list`）与
  `attachExternalSession`（`attach_external`，优先经 `session/load` 重放，仅支持 `resume` 时创建本地空会话）。
  插件沿用 DSH 侧栏的会话列表。登录类 RPC（`authenticate`、`logout`）有意排除，由外部 CLI 自行管理。
- **由 DSH 接管**。
  结束当前工作并处理审批与待回答提问后，在输入区底栏点击**由 DSH 接管**，或在会话顶栏菜单点**由 DSH 接管…**。
  只读提示条也保留接管按钮。确认框会列出阻止安全接管的原因。
  选择**强制接管**会中止当前回合并丢弃待审批请求和待回答提问。
  队列有变化时需要重新确认，接管保存成功后才清除排队追问。
  DSH 会先检查默认预设和存储。若提示接管状态未保存，请检查存储后重试。
  原生智能体已启动时，发送会暂停到接管完成。
  接管成功后，你可以在原对话中续聊或使用原生会话分叉，历史保留，无法切回 ACP。
  只有远端编号有效且智能体明确支持删除时，确认框才用红字和垃圾桶图标提示删除风险。
  只有在你确认、DSH 接管成功并保存接管状态后，插件才尝试对该编号调用 `session/delete`。
  插件会复用空闲连接，没有可用连接时在后台尝试。
  远端删除失败也不会撤销接管。
- **主动更新**。已连接的智能体在空闲时主动推送内容，插件会另开一个回合，在回合头标明来源和触发原因。
- **伴侣插件**。`@miorin/dsh-acp-agents/companion` 定义两个可选的 Cordis 服务。
  Host 侧 `acpSessions` 支持查询会话、通过 `isAcpOwned(id)` 核对执行归属以及订阅状态变化。
  伴侣插件无法通过它接收原始扩展帧、代发消息或注入回合。
  Client 侧 `acpActiveSession` 跟踪当前视图、会话、配置档和工作区。
  `getHeroTarget()` 可查询新会话当前选中的接收方，最终以发送时的选择为准。
  `getAgentRoster()` 返回已启用的智能体列表、全局 `defaultMode` 与全局默认选择。

8 语界面词条统一以 `locale/*.json` 为单一来源，浏览器包裁剪宿主专用键并启用语法/空白压缩。

## 限制

- **单次委派与多轮会话分工。** `ask_acp` 每次委派一个任务，父会话接收最终助手文本和按需发送的权限通知。
  单次委派直接拒绝 `elicitation/create`。多轮追问、完整工具 diff/终端流、
  逐条人工权限审批（`sessionPermission: ask`）与交互式结构化提问均在原生「新会话」Hero 发起的交互式 ACP 会话中使用。
- **权限范围。** 三种策略只处理子 agent 发来的 `session/request_permission` 请求。
  `mode: auto` 或 Codex `mode: agent` 等模式可自行执行操作。
  插件不提供额外沙箱。被拒后如果子 agent 以空文本结束，结果会带被拒次数诊断。
- **默认后台执行。** 启动阶段取消工具调用会停止启动。
  发布后子 agent 脱离调用方信号独立运行，仍受父会话生命周期约束。
  插件检查进程清理结果后，DSH 发送完成通知。
- **不进全局模型选择器。** profile 与模型出现在这个工具里，不出现在 DSH 的模型选择器里；ACP agent 不是 LLM 路由。
- **厂商选项不统一。** 只有 agent 暴露 ACP 配置项时才能选模型与 effort；否则要在厂商自己的命令、参数、
  环境变量或配置文件里固定。
- **DSH 不统计成本。** 父会话不计量子 agent 的 token；费用由子 agent 的订阅或 API key 承担。

[项目文档](docs/README.md)
