# ACP 外部智能体

[English](README.md)

基于同一套 ACP v1 协议内核同时提供两种外部 [ACP](https://agentclientprotocol.com) agent 使用方式：

1. **单次委派（`ask_acp` 工具与 `/acp-<profile> <任务>` 斜杠命令）**，支持按 profile 与运行时配置模型及推理等级。
2. **交互式多轮 ACP 会话**，直接运行于 DSH 原生会话（`session-<uuid>`）并复用整套原生聊天界面。

委派模式下，调用默认在子 agent 启动后立即返回，答案稍后以完成通知到达；需要同一次调用拿到最终文本时传 `wait: true`。
也可以直接在 Web 输入框用[斜杠命令](#斜杠命令)发起后台委派，例如 `/acp-codex <任务>`。

交互式对话在首条消息时即创建 DSH 原生会话，实时流式写入无损、符合 V4 约束的结构化事件，
直接继承 DSH 原生排版、工具卡片、右栏本地文件预览、全文搜索、置顶与归档。
插件仅保存轻量的绑定元数据（`acp_session` v2），在中控台管理活跃进程与审批，
并在 ACP 托管期间按会话接管底部输入区；点击「由 DSH 接管」即可原位零拷贝交回 DSH。
停用插件后，已落盘的原生会话历史依然可以直接查阅。

DSH 已有官方的一次性 ACP 子代理后端 `@deepseek-ai/dsh-subagent-acp`。
本插件保留一次性执行模型和它「先关 stdin、再逐级终止」的收尾方式，补上官方后端刻意省略的部分：一个工具覆盖多个厂商，
以及通过 `session/set_config_option` 在运行时选模型、按 profile 设置模型与 effort 默认值。

## 依赖

- 至少一个已安装并登录的 ACP agent，
  例如 `npx -y @agentclientprotocol/codex-acp` 或 `npx -y @agentclientprotocol/claude-agent-acp`。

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

插件在 `cordis.patch.yml` 中默认带三个 profile（Codex、Claude Code、Antigravity）及其默认 `sessionOptions`。
没有安装对应 CLI 时删除或调整那一项：

```yaml
profiles:
  - id: codex
    label: Codex
    command: npx
    args: ['-y', '@agentclientprotocol/codex-acp']
    permission: reject
    sessionOptions:
      mode: agent
  - id: claude
    label: Claude Code
    command: npx
    args: ['-y', '@agentclientprotocol/claude-agent-acp']
    permission: reject
    sessionOptions:
      mode: auto
  - id: antigravity
    label: Antigravity
    command: agy
    args: [acp]
    permission: reject
    sessionOptions:
      mode: auto
```

`permission: reject` 只处理子 agent 主动发给本插件的 `session/request_permission` 请求，它不是沙箱，
也不能约束自治会话模式（例如 Claude Code 与 Antigravity 的 `mode: auto`，或 Codex 在自身沙箱内运行的 `mode: agent`）：
当子 agent 在自身模式策略内直接执行操作而不发送权限请求时，`permission: reject` 不会生效。
若改为 `permission: allow`，则所有收到的权限请求都会自动放行，且子进程始终以当前用户身份运行。

## 插件详情页图形化运行时设置与智能体管理

在 **插件 → ACP 外部智能体** 中无需编辑 YAML 或重启 DSH 即可管理宿主设置与 ACP 智能体，
修改立即生效且不中断运行中的 ACP 轮次：

- 实时开关交互式多轮会话（`sessions`）。
- 控制收起侧栏后左上角「新建 ACP 对话」快捷按钮的显隐（`collapsedNewButton`）。
- 控制在「由 DSH 接管」成功或归档会话后是否自动调用远端 `session/delete`（`deleteRemoteOnReleaseOrArchive`，
  默认开启；显式执行 ACP 删除始终尝试清理远端）。
- 配置全局 `mcpServers`（`stdio`、`http`、`sse` JSON 数组）并转发给所有外部 ACP 智能体；单智能体条目按 `name` 原位覆盖。
- 以分钟为单位设置全局可恢复会话的空闲休眠时长（`0`–`1440`，`0` 表示关闭自动休眠），
  并支持按智能体单独覆写空闲休眠时长（例如将常驻型设为 `0` 常驻，其余照常休眠）。
- 按智能体独立启用或停用（`enabled` 开关），停用后立即从 `ask_acp`、斜杠命令与新建会话选择器隐藏，
  同时保留配置与历史会话。
- 从内置纯数据模板（Codex、Claude Code、Antigravity、OpenCode）预填，
  或通过**表单（stdio 命令，含无损布尔/字符串 `sessionOptions` 与单智能体 `mcpServers`）**与**JSON 定义**两种
  通用形式新增、编辑、恢复默认或删除 ACP 智能体；保存前展示完整启动命令与 MCP 摘要预览，
  复制可分享 JSON 时自动省略 `env` 与所有 MCP `env`/`headers` 值。
- 按智能体调整单次委派权限策略（`reject` / `allow`）与交互式会话权限策略（`ask` / `allow` / `reject`）。
- 单独或一键重置宿主覆写项，回到 `cordis.patch.yml` 基线配置。

宿主覆写与自定义智能体定义持久化在独立 `acp_settings` storage domain 中，
通过同源鉴权路由 `GET` / `POST /api/acp-agents/settings` 读写；`cordis.patch.yml` 仍可作为初始基线配置使用。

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
        sessionOptions:
          mode: agent
      - id: claude
        label: Claude Code
        command: npx
        args: ['-y', '@agentclientprotocol/claude-agent-acp']
        permission: reject
        sessionOptions:
          mode: auto
      - id: antigravity
        label: Antigravity
        command: agy
        args: [acp]
        permission: reject
        sessionOptions:
          mode: auto
```

| 字段 | 含义 |
| --- | --- |
| `id` | 工具枚举值、provider 后缀与斜杠命令后缀（`/acp-<id>`）；小写字母、数字、连字符。 |
| `command`、`args`、`env` | 子进程的精确启动方式；`env` 叠加在已清洗的父进程环境上。 |
| `permission` | 仅处理单次委派（`ask_acp` / 斜杠命令）中收到的 `session/request_permission` 请求。`reject`（默认）优先选择 `reject_once`/`reject_always`（无拒绝项时回退 `cancelled`）；`allow` 优先选择 `allow_once`/`allow_always`。两者都不是沙箱，也不约束自治模式。 |
| `sessionPermission` | 交互式多轮 ACP 会话的权限策略：`ask`（默认，渲染交互式权限卡片人工审批）、`allow` 或 `reject`。自动策略优先 `*_once` 并回退 `*_always`（均无时返回 `cancelled`）；仅传 `toolCallId` 的权限请求会自动复用缓存的 `tool_call` 上下文，并支持 `$/cancel_request` 以 `-32800` 撤回在途审批或提问。 |
| `model`、`effort` | 在 agent 暴露 ACP 会话配置项时应用的默认值。 |
| `sessionOptions` | 按 id 应用的其它 ACP 会话配置项，支持非空字符串或布尔值（例如 `{ mode: auto, fast: true }`；布尔值会携带 `type: 'boolean'`，并兼容顶层 `modes` 与 `session/set_mode`）；agent 没有广告该 id 时启动失败并列出可用 id。 |
| `mcpServers` | 可选，按智能体配置的 MCP 服务器（`stdio`、`http`、`sse`；`env` 与 `headers` 均支持对象或 `{ name, value }[]`）。按 `name` 与全局 `mcpServers` 合并并原位覆盖，不会暴露给 `ask_acp` 模型参数。 |
| `modelConfigId`、`effortConfigId` | 自动按 category/id 发现不适用时，显式指定的配置项 id。 |
| `timeoutMs` | 可选，每个 profile 的取消预算（毫秒）；省略时沿用插件 `timeoutMs`（默认不限时），设为 `0` 可关闭继承的插件时限。 |
| `idleTimeoutMs` | 可选，按 profile 覆写可恢复（`session/load`）交互式会话的空闲自动休眠时长（毫秒，`0`–`2147483647`）；`0` 表示该 profile 禁用空闲休眠，省略时继承全局 `sessionIdleTimeoutMs`。 |
| `teardownMode` | 可选，子进程收尾策略：`kill`（默认，EOF 优先并在超时后升级强杀）或 `detach`（适用于附着到外部常驻守护进程的 stdio 桥接器：正常休眠、`disconnect` 与插件 `dispose` 时仅关闭 `stdin` 等待桥接退出而不调用 `terminate()`，但界面二次强制停止 `cancel(id, true)` 与单次委派超时仍会终止失控子进程）。 |

插件级字段：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `toolName` | `ask_acp` | 模型可见的工具名。 |
| `maxDepth` | `1` | 允许调用该工具与斜杠命令的最深委派层级；`0` 表示两者均不注册。 |
| `timeoutMs` | 无（不限时） | 可选，委派任务的默认取消预算（毫秒）；省略或设为 `0` 不限时。 |
| `maxOutputChars` | 100000 | 委派最终答案保留的 Unicode 码点数上限。 |
| `sessions` | `true` | 在宿主提供 `connection` / `layout` 服务时是否启用交互式多轮 ACP 会话路由与面板。 |
| `deleteRemoteOnReleaseOrArchive` | `true` | 在「由 DSH 接管」成功或归档会话（`workspace/session-archived`）后自动尝试调用远端 `session/delete`；`workspace/session-stop` 仅断开进程。显式执行 ACP 删除始终尝试清理远端。 |
| `mcpServers` | `[]` | 可选，全局 MCP 服务器配置（`stdio`、`http`、`sse`），转发至所有外部 ACP 智能体并可按 `name` 在 profile 覆写；agent 缺少 `mcpCapabilities.http` 或 `mcpCapabilities.sse` 时明确报错。 |
| `defaultCwd` | 工作区默认目录 | 可选，新建交互式 ACP 会话时的默认工作目录。 |
| `sessionTimeoutMs` | `profile.timeoutMs` 或不限时 | 可选，交互式 ACP 会话单轮 prompt 的超时预算（毫秒）；省略或设为 `0` 不限时（`0` 覆盖 `profile.timeoutMs`）。 |
| `sessionIdleTimeoutMs` | 15 分钟 | 可选，支持 `session/resume` 或 `session/load` 的交互式会话空闲自动休眠时长（毫秒）；设为 `0` 关闭自动休眠。 |
| `disposeEofGraceMs` | 6000 | 强制终止前的退出宽限。取消时，在这段时间内先应答在途权限请求，再关闭 stdin 等待退出。 |
| `disposeGraceMs` | 3000 | 逐级终止与等待进程范围静默的上限。 |

## 使用

父会话模型调用一个工具。默认在子 agent 启动后立即返回：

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
需要同一次调用拿到最终文本时加 `wait: true`。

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
`wait: true` 的预算也包括等待子进程退出的时间。
答案已到达时，若收尾期间先发生超时或调用方取消，工具在清理完成后报告相应错误，并附上答案。
若无法确认托管的子进程已全部退出，同步调用报错，后台通知标记为 `error`。
两种方式都附上清理诊断和已收到的答案。

`model` 与 `effort` 优先于 `sessionOptions` 中相同 id 的设置。
通过 `sessionOptions` 选择模型时，按新模型公布的档位校验 `effort`。
发送 prompt 前，插件用 agent 的最新配置逐项核对所有最终请求值。
选项消失或值被改写时，启动失败并指出对应选项。
`maxDepth` 按调用方真实的委派深度判断，嵌套子代理只在层级允许时看到该工具。

### 斜杠命令

在 Web 会话输入框开头输入 `/委派` 或 `/acp`，默认可选 Codex、Claude Code 和 Antigravity。
输入 `/codex` 可找到「委派给 Codex」，旁边的灰色 `acp-codex` 是命令名。
选中后填写任务，按回车提交。也可以直接输入完整命令。

```text
/acp-codex 检查这个模块的并发行为。
```

执行 `/acp-<profile> <任务>` 会直接向 `acp:<profile>` 发起一次后台委派（`delivery: 'parent'`），
不会产生模型消息，也不会切换当前会话运行的 agent。
它使用该 profile 的默认 `model`、`effort` 与 `timeoutMs`，末尾附加与 `ask_acp` 相同的委派约束，
立即返回含 profile 名与子 agent 名字的本地化回执；最终答案稍后以完成通知到达父会话。
本次运行也会出现在多智能体菜单的 ACP 活动卡片中，标题取任务首行（单行、最多 80 字符，空则回退为 `ACP <label>`）。
命令启动后还会向当前会话注入一条模型可见的 context notice，记录命令、profile、子 agent 名与完整任务；
它不会唤醒空闲的模型，而是在下一次请求（通常就是完成通知所在的那次）进入上下文。
父会话在该步之前被取消或销毁时，尚未领取的 notice 可能被丢弃。

菜单标题、说明、任务提示和回执跟随 Web 界面语言。自定义名称保持原样。
本地化标题用于搜索，直接输入整行时请用 `/acp-<id>`。
未识别的普通文本可能作为聊天消息发出。

- **仅使用默认配置。** 任务以 `--model`、`--effort`、`--wait` 或 `--cwd` 选项开头时，命令会拒绝启动。
  可以在正文里提及这些选项，例如 `/acp-codex 解释 --wait 的作用`。
  需要覆盖参数时请让智能体调用 `ask_acp`。
- **修改后重试。** 附件、无效选项、深度超限或启动失败时，Web 输入框保留草稿。
  如果没有收到启动回执，先查看活动记录，避免重复委派。
- **入口与权限。** Web 命令供所有者使用，启动反馈显示在输入区，进度记录在 ACP 活动中。
  同一宿主的命令目录不再列出这些命令，仅通过该目录调用的其他客户端无法使用它们。
  没有 Web 入口时，插件沿用宿主命令目录。
  宿主按明确的语言偏好显示回执，自动语言回退为英文。
- **无头宿主与深度限制。** 没有 `commands` 服务的无头宿主仍会正常挂载所有 provider 与 `ask_acp`。
  未配置 profile 或 `maxDepth: 0` 时不注册命令；嵌套会话在执行命令时会再次校验 `maxDepth`。

### 交互式 ACP 会话（原生界面面板）

点击左上角的 **新 ACP 会话** 打开全局面板，
或在桌面端按默认快捷键 `Cmd+Shift+N`（macOS）/ `Ctrl+Shift+N`（Windows/Linux）直接打开新建准备页并聚焦输入框。
该快捷键注册为 `acp.session.new`，Web 端因浏览器拦截 `Cmd/Ctrl+Shift+N` 默认留空，
各端均可在 DSH 的 **设置 → 快捷键**（`Cmd/Ctrl+/`）中自定义或清空；收起左侧栏时，
左上角「新建 ACP 对话」按钮的悬停提示会同步显示当前有效按键。
点击标签栏的 **＋** 新建对话，按 `Esc` 可返回之前的会话。
侧栏按工作区混排 ACP 和原生会话，可以按标题查找。正文搜索、拖拽、置顶、常驻和归档适用于原生会话。
旧记录无法唯一匹配工作区时归入未分组。打开历史不会唤醒进程。
每条对话只打开一个标签。在侧栏右键点击会话或按 `Shift+F10` 可打开会话菜单。
点 **×** 只关闭标签，会话记录、草稿和后台任务都会保留。
聚焦标签后可用左右方向键切换，`Home`、`End` 跳到首尾，`Delete` 关闭当前标签。

中控台按实际存活的受管 ACP 进程计数，预加载、空闲保活和正在停止的进程各占一行。
同一行显示待审批数量。可逐条审阅请求、返回对话或从菜单停止进程。
进程退出后该行消失，会话仍在侧栏。

- **新建与改名**。
  在准备页选择工作区和配置档，也可以先预加载客户端调整设置。准备页会记住上次选择的工作区与配置档，
  交互式会话也会按配置档记住上次选择的模型与推理等级供后续新会话自动沿用（权限模式与其他选项仍遵循配置档设置，
  单次委派不受影响）。
  发送首条消息时记录所选工作区，复用已加载的客户端或启动新进程。启用可选的「输入消息转场」插件后，
  输入框会移动到首条消息在对话里的位置（在 ACP 对话里用自有输入框发送的后续消息照常显示）。
  双击当前标签可直接修改标题。
- **ACP 审批与结构化提问**。交互式会话在握手中声明 `clientCapabilities.elicitation.form`，
  支持 ACP 智能体通过 `elicitation/create` 发起结构化表单提问（如 Antigravity 的 `ask_question`）；
  单次委派（`ask_acp` / `/acp-<profile>`）省略该能力并直接拒绝以保持非阻塞，`sessionPermission` 策略也不会自动代答提问。
  启用侧栏中控台后，点击运行项可进入会话，点击「ACP 审批」可原地查看命令、变更和所有权限选项，
  点击「待回答」可原地填写单选、多选、自定义文本、数值或确认框而不干扰主输入框草稿；
  点击面板里的会话名可跳转到来源会话，按 Esc 或点击面板外部只收起面板。
  停用中控台后，输入框上方恢复原审批卡（支持 Enter 放行、Esc 拒绝）与原生风格提问卡片。
  已回答的提问会以标准 `ask_user_question` 事件写入原生会话日志，直接复用 DSH 内置问答卡片展示。
- **原生对话原语、图标与输入栏**：直接复用 `'conversation'`/`'chat'`/`'common'` 共享词条并渲染 `UserMessageBubble`、
  `MarkdownText`、`DisclosureRow`、`ReadBlock`、`DiffBlock`、`TerminalBlock`、`CommandText`、`CodeBlock`、
  `FileTypeIcon` 与 `JsonTree`，末尾提供 `TextShimmer` 运行状态、输入区上方的计划进度条与运行期追问队列、
  原生 `Toast` 错误提示、带 `PermissionIcon*` 语义图标的模式选择器、合并带搜索的两级 `Model + 推理等级` 选择器、
  输入卡片下方的上下文占用环（`AcpContextMeter`）、失败不丢失的按会话草稿保存，
  以及对 DSH 通用设置中会话细节偏好（`ui-chat` 的 `transcriptView`、`collapseTiming`、`foldedReplies`）、
  繁忙发送行为（`ui-conversation` 的 `busyEnter`）与对话列宽的实时遵循。
- **语音输入**。启用 DSH 语音输入后，新建页和已有会话都能点麦克风听写。
  转写期间改过草稿时，点「插入」将结果放到当前光标处。
  「口述润色」可用选定的模型自动或按需整理本次听写。
  手动润色后，输入框原位标出改动。点击某处可单独换回旧词，点弯箭头切换整段，点对勾收起。
  麦克风旁的对照按钮可再次打开并注明所用模型，圆点提示值得核对的变化。
  失败时同一按钮用于重试。选中文本框里的文字也会出现润色按钮，点击后只发送选中部分。
  在这一段前后继续写，仍能定位时就能换回。
  手改本段、发送、切换会话或重新录音后，旧操作消失。
- **本地术语校对**。启用「草稿术语校对」后，工具栏会显示建议数量。
  点开可以逐项处理或勾选多项一起应用。
  键入和粘贴的文字也能校对，无需麦克风。
- **运行中插话发送（`_session/steering`）**：当外部 ACP agent 在 `initialize` 顶层声明
  `_meta.steering.supported: true`（如支持 steering 的 `codex-acp` 与 `claude-agent-acp`）时，
  运行中支持按 DSH 原生 `busyEnter` 设置与 `Cmd/Ctrl+Enter` 在「排队发送」与「插话发送」之间互补切换，
  也支持在追问队列中单条插话或空输入框按 `Cmd/Ctrl+Enter` 顺序插话全部排队消息；
  请求携带 `idleBehavior: 'promptRequired'`，遇回合刚好结束的竞态由 Host 自动无缝回退为标准 `session/prompt`，
  未声明该能力或等待权限审批时自动保持纯排队。
- **恢复、关闭、删除与外部会话接入**。
  重新连接优先使用 `session/resume`（未广告时回退 `session/load` 并过滤重复回放），
  非强制断开/休眠时若支持则发送限时 `session/close`。
  恢复被拒时会直接报错，不回退 `session/new`。
  `GET /api/acp-agents/sessions/external` 与 `acpSessions` 伴侣服务提供 `listExternalSessions`
  （`session/list`）与 `attachExternalSession`（`attach_external`，优先经 `session/load` 重放，
  仅支持 `resume` 时创建空会话）；插件不单独实现外部会话列表 UI（由 DSH 侧栏负责）。
  登录类 RPC（`authenticate`、`logout`）有意排除，由外部 CLI 自行管理。
  选择**全新开始**会保留可见历史，开启新的上下文。
- **轮次历史**。重新连接后，新记录仍保留各轮已知的结束原因、工具活动和该轮最后一次上报的计划。
  伴侣插件可通过 `acpSessions.getConversation(id)` 读取这些信息和本地截断标记。
  回合结束时可能没有最终答复。旧记录可能缺少这些字段。
- **交接预览**。打开 ACP 对话右上角的 **… → 交接预览**，选择档位后点**复制交接内容**。
  「骨架」保留要求、插话、答复和未决事项（最多 2,000 字符）。
  默认的「摘要」补充工具统计、退出码和文件线索（6,000 字符）。
  「详细」按记录顺序展开过程消息和逐次工具概况（16,000 字符）。
  默认按轮展示，可区分用户要求、插话、助手答复、后台唤醒和工具结果。
  顶部统计本档收录的轮次、工具调用，以及异常或未完成的调用、错误和待审批请求。
  核对区另列最后纳入的回合和所选历史里的未完成计划。
  点**文本预览**查看复制到剪贴板的文字，点**按轮查看**返回。
  三档都从当前上下文的原件重新取材，随答复和工具进展更新。
  点**查看 ACP 原件**可回到相应轮次核对原话与路径。
  确认期间收到新内容时，检查变化后点**已核对最新内容**。
  预览只读，不请求模型，不含思考和原始工具载荷。
  复制不会发送消息或创建原生会话。
- **由 DSH 接管**。结束当前工作并处理审批后，在会话顶栏菜单点**由 DSH 接管…**；只读恢复提示条保留按钮。
  确认面板会列出仍阻止安全接管的状态；只有明确选择**强制接管**，才会中止当前回合并丢弃待审批请求与排队追问。
  正常输入区不显示接管按钮。确认前检查原工作区、收录轮次和省略内容。
  原件中的工作区编号和目录必须同时匹配。无法确定原工作区时，可用**复制到 DSH**指定目标。
  点**确认由 DSH 接管**后，侧栏原入口转到 DSH，无法切回 ACP。
  原件转为只读，可在原生会话顶栏点**查看 ACP 原件**对照。
  草稿与排队追问不会自动发出。浏览器允许临时存储时，刷新同一页面后仍可从原件复制这些文字，关闭浏览器标签前请自行保存。
  中断后点**重试接管**，宿主会核验同一目标并补齐关联。
  只有能确认尚未写入历史时才能撤销。
  部分写入或来源冲突都会阻止重复写入。
- **复制到 DSH**。另选工作区或想保留 ACP 继续对话时，用复制建立独立会话。
  接管和复制都要求当前上下文的每轮已有结束记录。
  **从这一轮分支**可选取首个未结束回合之前的历史。
  两者都要选择目标工作区并确认。独立会话保存成功但关联失败时，可从回执打开已保存的会话。
- **导入后的历史**。每个收录的回合对应一个原生回合，用户插话留在原回合，用户和助手消息保留各自角色。
  历史工具按所选档位记录调用和结果，摘要中的同类调用合并显示。
  后台唤醒、审批和待办作为历史上下文保留。新会话等你发出下一条消息后再继续。
  导入的是选中的历史，原始模型步骤和未收录的内容无法还原。
  续聊使用新会话自己的模型、工具和权限，不重跑历史工具，不继承审批授权。
  每次实际送给模型的历史范围取决于目标的上下文策略与预算。
- **自主唤醒轮次与伴侣插件接缝**：支持以 `kind: 'wake'` 锚定的自主唤醒轮次（渲染为紧凑的自主唤醒回合头而非用户气泡），
  既可由空闲长连 ACP 子进程主动推送触发，也可由同进程伴侣插件驱动。
  通过 `@miorin/dsh-acp-agents/companion` 导出的可选 Cordis 服务契约向伴侣插件提供 Host 侧 `acpSessions`（只读会话查询、
  按 `profileId` 内存透传非标准扩展通知，
  以及受控唤醒/自治回合桥接）与 Client 侧 `acpActiveSession`（实时响应主面板进出、
  会话切换与 Hero profile/工作区变更的焦点快照）。

## 限制

- **单次委派与多轮会话分工。** `ask_acp` 与 `/acp-<profile>` 仍然是一次性子代理委派，
  父会话只收最终助手文本，并直接拒绝 `elicitation/create` 以保持非阻塞；多轮追问、完整工具 diff/终端流、
  逐条人工权限审批（`sessionPermission: ask`）与交互式结构化提问均在交互式 **ACP** 面板中使用。
- **没有人工审批。** `permission: reject` 只回答子 agent 发来的 `session/request_permission` 请求，
  可能让需要向客户端申请权限的任务失败；`permission: allow` 会批准所有收到的请求。
  两者都不是沙箱，`permission: reject` 也不会约束 `mode: auto` 或 Codex `mode: agent` 等在自身策略内放行的自治模式。
  被拒后如果子 agent 以空文本结束，结果会带被拒次数诊断。
- **默认后台执行。** 启动阶段取消工具调用会停止启动。
  发布后子 agent 脱离调用方信号独立运行，仍受父会话生命周期约束。
  插件检查进程清理结果后，DSH 发送完成通知。
- **不进全局模型选择器。** profile 与模型出现在这个工具里，不出现在 DSH 的模型选择器里；ACP agent 不是 LLM 路由。
- **厂商选项不统一。** 只有 agent 暴露 ACP 配置项时才能选模型与 effort；否则要在厂商自己的命令、参数、
  环境变量或配置文件里固定。
- **DSH 不统计成本。** 父会话不计量子 agent 的 token；费用由子 agent 的订阅或 API key 承担。

[项目文档](docs/README.md)
