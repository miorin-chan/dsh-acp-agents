# 实现与验证

## 2027-01-01 输入栏提交通路、主操作区与排队追问区对齐原生

- **范围**：分两阶段对齐原生 `InputBar` 与 `QueueDock`（不修改 DSH 本体，
  不变更包版本号）：阶段一（`04bb5ae`）将活跃 ACP 提交接入 `SessionInputShell.submit()`、
  固定修饰键 `aria-label` 并修正 `aria-busy` 以兼容 `dsh-composer-queue-indicator`、
  补齐正常 `end_turn` 空闲态 `enqueue` 回退 `session/prompt` 与 SSE `awaitingDetail` 期间的行锁定保留；
  阶段二收敛单一主蓝色按钮姿态、原生圆弧加载图标、`data-submission-echo` 本地乐观队列回显、
  `AcpQueueDock` 单条无标题与多条默认折叠布局、`FileTypeIcon` 附件芯片、`conversation.user.text` 渲染、
  `[编辑, 删除, 发送/插话]` 按钮顺序、禁用插话提示与 8 语 `steerUnsupported` / `steerBlockedInteraction` 文案，
  并同步更新 `DESIGN.md`、`README.md`、`README.zh.md` 与 `CHANGELOG.md`。
- **自动检查**：
  - `pnpm run build` 与 `pnpm run check`：`build:tools`、`build:types`、
    `test:unit`（**463/463** 通过，含本轮补充与修正的客户端、队列与宿主回归）、
    `typecheck`（client/host/test）及 `build.mjs --check`（28 项产物均最新）通过；
    `sync-types.mjs --check` 因当前非 DSH Shell 未设置 `DSH_INSTALL_DIR` 退出 1（`package.json` 未变更）。
  - `sync-template.mts --check dsh-acp-agents`（**1/1** 通过，0 问题；
    同步将 `test/client-session.test.mts` 中 12 处 DOM 空值 `assert.equal(..., null)` 改为 `assert.ok(... == null)`）、
    `dsh-notices/cli.mts --check dsh-acp-agents`（0 问题）、
    `new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`（通过）、
    `pnpm pack --dry-run`（通过）与 `pnpm run test:web`（**2/2** 通过）。
- **一次性 DSH Web 实机验收**：
  - 通过 `tools/dsh-web-drive` 同时加载 `dsh-acp-agents` 与 `dsh-composer-queue-indicator`，
    配置保持回合运行且未声明 `steering` 的本地假 ACP 智能体，在浅色与深色桌面视口（`1280×800`）下验证：
    运行中输入草稿仅显示单一语义主蓝色按钮（背景色分别匹配 `--dsw-alias-button-info-fill` 的 `rgb(65, 118, 230)` 与
    `rgb(122, 170, 255)`，无并列停止按钮）；按住 `Meta`/`Control` 时 `aria-label` 保持「排队发送」且省略 `aria-busy`；
    1 条带 `notes.txt` 的排队消息呈现无标题单行条（队列图标、`notes.txt` 文件芯片、
    `[编辑排队消息, 删除排队消息, 插话发送]`，插话按钮禁用且 `title` 为「当前智能体（Local ACP）未声明运行中插话能力」，
    无 `data-acp-queue-steer`）；2 条排队消息默认折叠为「2 条排队消息」标题栏并可点击展开两行；全程零控制台错误、
    零未捕获异常、零日志错误。
  - 窄屏视口（`390×844`）检查满足 `scrollWidth <= clientWidth`。
  - 未执行真实外部厂商 CLI 或实体手机验收。

## 2026-12-31 新会话默认执行模式、空白会话状态保持与离线选项记忆

- **范围**：统一 DSH 原生与 ACP 新空白会话的默认模式解析、状态保留、工作区切换迁移及离线选项交互，
  不修改 DSH 本体，也不变更包版本号。
  - `dsh-workspace-default-preset`（提交 `1ef10bd`）：在 `<workspace>/.dsh/agent-preset.json` 中新增工作区级
    `defaultMode: 'native' | 'acp' | null`，为 `workspacePresetDefaults` 提供 `getDefaults()` 与 `subscribe()`，
    并仅在存在启用 ACP 智能体时于工作区**默认**子菜单显示**新会话模式**。
  - `dsh-acp-agents`：在 `acp_settings` 中新增全局 `defaultMode`（`'native' | 'acp' | 'last'`，
    默认 `'native'`）并在详情页提供下拉选择；
    在 `conversationDomain`（`v2`）新增 `observed_options` 与 `ui_state`（`'hero'`）表，
    支持 `hero_select`、`profile_config`、`profile_model` 与 `preferredOptions`；
    `session-store.ts` / `hero-seat.tsx` / `input-integration.tsx` / `index.tsx` 实现按空白 `sessionId` 状态保持、
    Hero 工作区芯片切换迁移（区分侧栏 `startSession`）、切回 DSH 预设时保留预加载 `staged` 客户端以及离线 Hero 选择器；
    `acp-session.ts` 在应用 `preferredOptions` 前记录 `baselineConfigOptions`，避免首次启动污染观测基线。
- **验证**：
  - `dsh-workspace-default-preset`：`pnpm run build`、`pnpm run check`（**38/38** 项通过，
    含 `sync-types.mjs --check`）、`pnpm pack --dry-run`、
    `sync-template.mts --check` 与 `new-dsh-plugin/cli.mts --check` 均通过。
  - `dsh-acp-agents`：`pnpm test` 与 `pnpm run check` 通过 **447/447** 项单元测试与组件测试（新增或更新工作区芯片迁移、
    离线选择器、`defaultMode` 持久化与 `baselineConfigOptions` 基线回归），`typecheck`、
    `build.mjs --check`、`sync-types.mjs --check`、`pnpm pack --dry-run`、`sync-template.mts --check`、
    `check-inject.mts`、`dsh-notices/cli.mts --check`、`new-dsh-plugin/cli.mts --check`、
    `check-md-links.mts`（13 个文件，0 问题）与 `reflow md --check` 均通过。
  - 未执行真实外部厂商 CLI 或无头浏览器目视验收。

## 2026-12-31 ACP 工具规范映射与 `acp_tool` 专属视图

- **范围**：在 `plugins/dsh-acp-agents` 内落地三层覆盖方案（不修改 DSH 本体）：宿主侧多方言参数提取与原生工具映射、
  `update_focus` 等状态元工具降噪，以及客户端 `tool.call.toolview`（`key: 'acp_tool'`）专属视图。
- **实现**：
  - [acp-session.ts](../src/lib/acp-session.ts)：`extractToolFields` 新增 `_meta.toolName` /
    `_meta.claudeCode.toolName` 回退与数组形式 `command`（含 Codex `["bash", "-lc", "..."]`）提取。
  - [native-session-bridge.ts](../src/lib/native-session-bridge.ts)：
    修复 `buildReadPayload` 在 `offset > 1` 时的 `totalLines` 与行号严格递增校验；
    新增 `todo_write`（兼容 `update_steps`、`TodoWrite`、`update_plan` 并自动消歧重复标题，
    确保 `tool/call` 严格先于 `todo/write` 且相邻相同 `plan` 快照去重）、`apply_patch`、`run_code`、`web_search`、
    `glob`、`skill`、`subagent`（不写 `meta`）、`exit_plan_mode` 及 PascalCase 键名与 `edit` 合成 `meta.diffs`；
    `acp_tool` 兜底携带 `name`、推断 `kind`、解析后的 `locations` 与 `meta.syntheticOutput: true`。
  - [tool-row.tsx](../src/client/tool-row.tsx)、[locale.ts](../src/client/locale.ts)、
    [session-styles.ts](../src/client/session-styles.ts)、[index.tsx](../src/client/index.tsx)、
    `package.json`（`dsh.client.inject` 新增 `@deepseek-ai/dsh-client-ui-tool`）与 8 语词典：
    覆盖全部 10 种标准 `ToolKind` 原生图标与标题、`update_focus` 单行不可展开降噪、MCP 名称美化、
    `locations` 点击跳转、`meta.diffs` 与去壳输入/输出展示。
- **验证**：
  - `pnpm test` 与 `pnpm run check`（`DSH_INSTALL_DIR` / `DSH_NODE_EXECUTABLE` 指向本机 DSH 桌面版）：
    **445/445** 项单元测试与组件测试通过，`tsc`（client/host/test）零错误，
    产物一致性与类型钉住检查通过（匹配 DSH `0.4.1-alpha.1` / cordis `4.3.1-alpha.1`）。
  - `sync-template.mts --check dsh-acp-agents`、`dsh-notices/cli.mts --check dsh-acp-agents`、
    `new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`、`check-md-links.mts plugins/dsh-acp-agents`、
    `reflow md --check` 与 `pnpm pack --dry-run --json`（57 个包内文件）均零问题通过。
  - 未执行真实外部厂商 CLI 或无头浏览器目视验收。

## 2026-12-31 模型预设与发送保护

- `pnpm run check` 通过 438 项测试。明确返回空选项列表时，旧实现会把已撤销的模型重新放回菜单。
  回归测试验证仅在省略目录时重试已存配置，收到空列表则保留冲突并允许用户确认当前配置。
  另覆盖缺失回执、模型和等级分步切换、旧会话目录回填、插话及出队期间配置变化。
- `npm run test:native` 以编译后的 `lib/acp.js` 验证临时离线安装的 `acp-native-fixture`。
  审批策略为 `reject`，未指定模型。命令行入口、`npm exec`、`npx` 共三项通过，覆盖拒绝、取消与进程回收。
  `pnpm run test:web` 的独立运行和伴侣插件组合两组回归均通过。
- 在工作区构建两个插件后运行 `node fixtures/check-model-presets.mts`。
  一次性 DSH Web 配置使用本地 `local` 智能体，分别以正反顺序加载两插件。
  Chromium 浅色桌面和深色触屏模拟均从 Alpha 的显式默认档切到 Beta。
  失效的 `retired` 档返回预期的 409，界面显示实际的 Low，保留草稿，代理未收到消息。
  选择 High 并手动发送后，代理只收到一次请求。
  再切到 Alpha 并重置，实际请求日志确认显式空档和 Beta / High 均正确恢复。
- 原生回合追加前若配置失效，回归测试确认不会追加回合。
  若变更发生在追加后、落盘期间，原生历史会保留中断记录，客户端收到失败，代理未收到消息。
  未调用付费模型，未在实体手机或 Safari 上验证。

## 2026-12-30 伴侣服务与接管后的会话模式

- macOS arm64 下 `pnpm run check` 通过 404 项测试。
  伴侣服务仍能订阅会话状态、查询待审批请求和提问，不再转发原始扩展帧或提供注入回合的入口。
  已连接的子进程主动推送时仍能开启独立回合，并在正常结束后发送排队追问。
- `npm run test:native` 通过 3 项[原生测试](../scripts/verify-native.mts)。
  构建后的 `lib/acp.js` 在临时用户目录中通过命令行入口、`npm exec` 和 `npx` 启动离线安装的 `acp-native-fixture`，
  审批策略为 `reject`，未配置模型。
  参数传递、模式回退、配置拒绝、取消和进程回收均符合预期。
- `pnpm run test:web` 通过单插件和伴侣组合两组[浏览器回归](../scripts/verify-web.mts)。
  在一次性配置中使用本机模拟模型和测试智能体，检查新会话模式、归档撤销、结语发送和原生接管。
- 在不含工作区工具和相邻插件的独立副本中执行 `pnpm install --frozen-lockfile` 和 `pnpm run test:web`，两项回归均通过。
  锁定回退 0.1.8、休止符 0.1.10、常用附言 0.1.4、会话提示音 0.1.10。
  两种环境均用 `Mod+Enter` 保存结语并检查发送后及时清除草稿。
- `node fixtures/check-takeover-preset.mts --without-forge` 通过两组[接管检查](../fixtures/check-takeover-preset.mts)。
  工作区的「发布审阅」仅应用于新空白会话。
  接管已有 ACP 回合时显示「智能体模式」，首个原生回合前可改为「聊天模式」，发送后顶栏显示所选模式。
  单独启用 ACP 时保留全局默认。默认联动检查在外层沙箱中显示「无法读取 Git 信息」，本次未验证 Forge 的 Git 状态行。

## 2026-12-29 Windows 与 Linux 原生 ACP 回归

[Native ACP 工作流](../.github/workflows/native.yml)在推送、
拉取请求和手动触发时分别使用 `windows-latest` 和 `ubuntu-latest`。
本地复现使用 Node.js 24 和 pnpm 11，在插件根目录执行 `pnpm install --frozen-lockfile` 和 `npm run test:native`。
原生 CI 与发布流程使用相同的安装命令，以便在发布前发现缺少构建脚本策略的依赖。
[原生验证脚本](../scripts/verify-native.mts)先构建插件，
通过 `lib/acp.js` 和 DSH 的本地进程服务启动[测试智能体](../fixtures/native-agent/agent.mjs)。
测试只使用临时用户目录、独立 npm 缓存和离线安装的本地包，审批策略为 `reject`，不登录账号、不配置模型或 MCP 服务。

| 入口 | 检查内容 |
| --- | --- |
| `acp-native-fixture` | 使用 npm 生成的 Windows `.cmd` 或 POSIX 符号链接，核对含中文和空格的工作目录与逐项 argv、ACP v1 握手、`auto` 回退到 `default`、文本回复和正常退出。 |
| `npm exec` | 显式要求不可用的 `sessionOptions.mode=auto` 时，在首条提示前报配置错误并回收进程。 |
| `npx` | 确认 `agent` 优先回退到 `workspace-write`，在提示到达后取消。智能体记录 `session/cancel` 和输入结束后仍保持运行，检查受管进程范围退出及智能体 PID 消失。 |

macOS arm64、Node.js 24.15.0、npm 11.12.1 的全新临时检出通过 3 项原生测试。
临时副本分别模拟丢弃空参数、忽略显式模式和遗留进程，三项均按预期失败。
`actionlint` 1.7.12 通过。
[首次原生 CI](https://github.com/miorin-chan/dsh-acp-agents/actions/runs/52623378806)在提交 `eb5e2b6` 上通过，
Windows 用时 61 秒，Ubuntu 用时 20 秒。

## 2026-12-29 Windows npm 启动与预设模式协商

- macOS arm64、Node 24.15.0 下 `npm run check:release` 通过 404 项单测和两组一次性 DSH Web 回归。
  [Windows 启动测试](../test/windows-launch.test.mts)模拟文件系统，检查传给宿主的参数数组、
  路径优先级、取消和不支持的启动器。
  另用 npm 11.12.1 自带的 `cmd-shim` 生成 Node 脚本和原生 EXE 的启动器样本，两种都解析成功。
  尚未在 Windows 或 Linux 上用真实账号执行完整对话。
- [模式协商](../test/session-options.test.mts)和[交互回归](../test/acp-session.test.mts)覆盖模式缺失、
  严格指定、错误或缺失回执、预加载转入对话和手动切换。
  [委派回归](../test/host.test.mts)确认回退提示和智能体原始回答分开返回。
  [设置测试](../test/settings.test.mts)覆盖表单和 JSON 间的模式与参数往返。
- [浏览器回归](../scripts/verify-web.mts)用只提供 `default` 和 `plan` 的模拟智能体核对
  `auto` 回退后的实际 RPC 和输入框提示。
  另在深色主题 1100 和 390 像素宽度下核对弹出提示、模式按钮可见性和页面宽度，均无水平溢出。

## 2026-12-29 全局和工作区默认智能体

- [设置测试](../test/settings.test.mts)覆盖保存、重新加载、清除与拒绝不可用项。
  [选择器测试](../test/client-session.test.mts)覆盖按会话定位工作区、失效项回退和本次选择。
  `npm run check:release` 通过 389 项单测和两组浏览器回归，工作区默认预设插件通过 20 项单测。
- 在一次性工作区使用 `mock/fixture` 和三个由 `node` 启动的[模拟智能体](../fixtures/web-agent.mts)。
  浅色与深色页面均从 DSH 聊天模式开始。
  通过设置选择 beta，右键工作区指定 gamma，首次切换选中 gamma。
  手选 alpha 后清除工作区覆盖，本次仍由 alpha 收件，下次由 beta 收件。
  重新设置 gamma 并刷新后由 gamma 收件。
  每次都核对了对应进程的请求记录，设置和切换本身没有启动智能体。
  清除两级选择后恢复首项 alpha。
- 单装 ACP 时全局选择和清除可用，另核对了 390 像素窄屏设置布局。
  单装工作区插件时保留原生预设菜单，清除 DSH 预设仍保留工作区的 ACP 选择。

## 2026-12-29 新会话使用默认预设

两个模式只在同一新会话页内保留选择。
移除跨会话记忆及相应恢复测试后，`npm run check:release` 通过 387 项单测和两组浏览器回归。

- [浏览器回归](../scripts/verify-web.mts)从聊天模式切到 Local ACP，带草稿往返后发送给模拟代理，
  再点「新会话」回到标准模式。
- 另在一次性环境启用工作区默认预设插件，指定聊天模式。
  首次切入 ACP 选中首项 alpha，改选 beta 后来回切换仍为 beta。
  发出首条消息后再新建，DSH 使用聊天模式，ACP 使用 alpha。
- [长列表检查](../fixtures/check-composer.mts)在浅色桌面和深色窄屏均能定位第 24 个智能体。
  [首条消息动画](../fixtures/check-message-motion.mts)通过。

## 2026-12-29 新会话预设选择面板

新建页复用 DSH 的 `Menu`、`SegmentedTabs` 和 `MenuItemButton`。
在临时配置中使用本机模拟代理及 `mock/fixture` 回环模型，验证以下行为。

- [组件测试](../test/client-session.test.mts)覆盖浏览另一页后取消、重新打开及预加载时原生预设切换被拒绝。
  旧菜单没有两个标签，旧切换逻辑在拒绝时仍会退出 ACP。
  修复后 387 项单测通过。
- [浏览器回归](../scripts/verify-web.mts)中，单插件用方向键和 Enter 选择 ACP，
  切回原生列表后按 Esc 取消，焦点回到入口，草稿仍发给原智能体。
  五插件组合用鼠标选择。两组均通过。
- [长列表检查](../fixtures/check-composer.mts)在浅色桌面和深色窄屏中加载 24 个模拟智能体。
  切换标签、滚到末尾和返回首行时，标签位置保持不变，无横向溢出。
  另在一次性环境选中倒数第二行后重新打开，已选行可见。
  选择原生预设后回环模型收到草稿，模拟代理没有启动。
- [首条消息动画](../fixtures/check-message-motion.mts)和[接管预设](../fixtures/check-takeover-preset.mts)均通过。
  macOS 下外层沙箱会阻止 Forge 创建子沙箱读取临时 Git 仓库，后者在外层沙箱外复验通过。

## 2026-12-29 结语直发、撤销归档与接管

发版前在 DSH 终端进入 ACP 仓库，运行 `npm run check:release`。
它先执行 `npm run check`，再执行 `npm run test:web`。
日常 `npm test` 和 `npm run check` 保持原有范围。[两个浏览器用例](../scripts/verify-web.mts)各用一个临时 DSH 配置档，
`local` 指向[本机模拟代理](../fixtures/web-agent.mts)，接管后使用回环模型 `mock/fixture`。

- 单独启用 ACP 和五插件组合均通过。撤销归档后无需刷新即可打开原行和历史。
  只有手动续聊才按原编号恢复 ACP，未补发或删除。
- 组合用例中，文字结语和带 PNG、TXT 的结语各送达一次。
  阻断提交后刷新仍可读取草稿和附件，重试后 PNG 字节一致，TXT 按文件名引用。
  确认接管后模拟代理收到一次删除请求，原会话日志的回合编号从 1 连续到 5。

### 发版检查的运行环境

本机需要 `dsh`、Chrome 或 Chromium（可用 `CHROME_BIN` 指定）。
工作区内先构建 ACP、休止符、会话回退、常用附言和会话声音。
检查只读核对四个配套插件的构建，保留 `Cmd/Ctrl+Enter` 保存结语和送达后立即清理副本的断言。

独立仓库按锁文件加载四个配套插件。已发布的休止符在 ACP 会话里可能把保存快捷键当作发送，
因此用 `Cmd/Ctrl` 加点击休止符按钮保存，等退场动画结束后检查副本已清除。
两边都从结语卡片直接发送。

发布工作流先运行常规检查。npm 在上传前通过 `prepublishOnly` 调用同一个[浏览器检查入口](../scripts/check-web.mts)。
GitHub Actions 使用 `pnpm dlx` 临时运行与 ACP 开发依赖匹配的 DSH 命令。
缺少依赖、浏览器无法启动或任一用例失败都会中止检查。

本地与临时独立仓均通过 387 项单测和 2 项浏览器回归。
模拟第五个插件加载失败和浏览器启动失败时，本地检查和发布前钩子分别返回 `1`，临时配置档均已清理。
独立仓只在本地模拟，未触发远程发布。

## 2026-12-28 独立开关 `ask_acp` 并默认关闭

- 用构建后的 `index.js` 挂载临时宿主并驱动真实 `opencode acp`（OpenCode 2.5.1），
  配置档 `opencode`，模型 `local/probe`（连向本机回环模拟模型服务器，不访问云端模型）。
  命令：`node <scratch>/smoke-delegation-toggle.mjs plugins/dsh-acp-agents`（在沙箱外执行，
  因为 OpenCode 需要本机回环服务）。
- 默认状态仅注册 `acp:opencode` provider，不注册 `ask_acp`。
  经 `POST /api/acp-agents/settings` 提交 `{ delegation: true }` 后立即注册 `ask_acp`，
  同步调用返回 `completed` 与 `TOGGLE-SMOKE-OK`。
  再提交 `{ delegation: false }` 后立即移除 `ask_acp`、保留 `acp:opencode` provider，
  陈旧引用调用以 `ask_acp is disabled` 拒绝。
- 单元测试另验证在途权限审批不因关闭 `delegation` 中断、`acp_settings` 重开回填覆盖、详情页开关默认关闭与 8 语词条齐全。

## 2026-12-28 移除单次委派的斜杠命令

原快捷入口允许用户跳过主模型，直接按配置档默认值启动后台任务。
它和 `ask_acp` 使用同一套委派和审批流程。在工作区其他插件、共享包和工具中未发现调用依赖。
旧命令文本不再触发委派，可能作为普通消息提交。

- 用构建产物分别挂载带命令服务的无头宿主、Web 宿主及带输入触发器的测试客户端。
  三者均未注册 ACP 命令或菜单来源。
  Web 命令路由已移除，设置、会话路由、provider 和 `ask_acp` 仍可用。
- 按新锁文件在隔离目录安装后，335 项测试及双端类型检查通过。
  通过 `ask_acp` 验证卸载插件会撤回待审批请求。打包预检确认命令模块未随包分发。
  复跑下述 OpenCode 放行和拒绝场景，结果一致。

## 2026-12-28 单次委派异步询问主智能体

- 用构建后的 `lib/acp.js` 驱动 `opencode acp`，临时配置档 `opencode` 使用本机模拟模型 `local/probe`。
  模型请求在空临时目录执行 `pwd`，OpenCode 的 `bash` 策略和插件的 `permission` 均为 `ask`。
  异步选择 `allow_once` 后收到 `completed` 和 `OK`。
  选择 `reject_once` 后适配器终止任务，收到 `aborted`，诊断包含一次权限拒绝、一次工具调用。
  测试未调用云端模型。
- 通过 DSH `SubagentRuntime` 和进程内 ACP 夹具验证 `wait: true` 转后台、跨回合找回、
  并发乱序答复、越权与重复答复拒绝及超时失效。
  斜杠命令测试覆盖通知与插件卸载。
  界面组件测试覆盖设置、编辑器和活动状态。
- 用 `gpt-tokenizer` 按单一 `antigravity` 配置档比较序列化工具定义，
  首次请求从 488 降到 378 词元，其中工具说明从 161 降到 59 词元。
  答复工具只在有未决请求时注册。实际计数取决于模型。

## 2026-12-26 修复 ACP 托管会话下 Session Panel 环境状态停止更新（`session/writer-held`）

- **根因与回归来源**：Session Panel 的**环境**区经 `forgePanel.follow(sessionId, signal)` 建立实时状态流，
  服务端 Typert `'session'` 参数查找会调用 `resolveAgent(sessionId)`。
  此前 `NativeSessionBridge.mountOwnedHandle` 仅持有 `sessionData` 独占写锁而未在 `ctx.agents` 注册存活 `Agent`，
  导致 `resolveAgent` 尝试二次 `open(..., { mode: 'write' })` 并抛出 `SessionAlreadyOwnedError`
  （`session/writer-held`），触发「状态已停止更新 / Git 与变更请求信息可能已过时」。
  早先原位复用 Hero 空白会话时曾意外保留存活 `Agent`，
  而在 `0.2.5`（提交 `c948db3`）为防止旧 `Agent` 缓存 `phase.lastTurn === 0` 在接管后重复写入 `turn: 1`、
  改为跳过已被存活 `Agent` 持有的空白会话后，所有正常 Hero 流程都新建了无 `Agent` 的写锁会话，使该问题稳定复现。
- **修复与精简范围**（`package.json` 保持 `0.2.5`）：
  - [native-session-bridge.ts](../src/lib/native-session-bridge.ts)：仅保留单一 `AgentHandle` 生命周期路径——
    经 `ctx[Symbol.for('cordis.root')]` 获取根级 `agents` 注册表并通过 `ctx.agents.create` /
    `ctx.agents.resume` 挂载 ACP 归属句柄（避免 Cordis 子上下文代理拒绝读取字符串属性 `ctx.root`，
    同时确保卸载时先结清进行中的回合再调用 `AgentHandle.dispose()`）；保持 `meta.agentPreset` 与预设挂载为空，
    使 `agentPresetSelectable` 在 ACP 回合期间维持可用；`agent/pre-step` 继续拦截原生 LLM 步骤；
    「由 DSH 接管」时先处置该 `AgentHandle` 再调用 `sessionController.resolveAgent`，
    以 `lastTurn === N` 恢复全新的 `ReactLoopAgent`。
    同时移除不再需要的 `sessionData` / `sessions.prepare/enter/announce` 回退分支、
    未读取的 `NativeHandle.agent` 字段（合并为单一 `dispose`）及 5 行空的 `import type {}`。
  - [session-harness.mts](../fixtures/session-harness.mts)：
    `createMemoryNativeSessions` 统一模拟独占 `sessionData` 写锁（`SessionAlreadyOwnedError`）、
    `agents.create` / `agents.resume` / `agents.get` 与 `sessionController.resolveAgent` 的 `session/writer-held` 语义。
  - [native-session-bridge.test.mts](../test/native-session-bridge.test.mts)：
    新增回归测试复用 `createMemoryNativeSessions` 并在 `ctx.extend({})` 下验证 `agents.create` / `agents.resume` 挂载、
    缺失 `Agent` 时触发 `session/writer-held` 的负向对照、`releaseToDsh` 刷新 `cachedLastTurn`、
    `dispose()` 先结算未完结回合再释放写锁、`forget()` 释放，
    以及缺少 `agents.create` / `resume` 时 `bridge.available === false`。
  - [check-takeover-preset.mts](../fixtures/check-takeover-preset.mts)：
    启用可选包 `@deepseek-ai/dsh-experimental-forge-bundle` 并初始化真实 `main` 分支 Git 仓库，在接管前后
    均断言 `[data-forge-checkout]`（含 `main`）与 `[data-forge-local]` 渲染且无 `[data-forge-connection]` 警告。
- **最终产物体积**（`scripts/build.mjs`）：
  - `index.js`：**6.8 KiB**
  - `client.js`：**235.4 KiB**
  - `client.settings.js`：**88.8 KiB**
  - `lib/native-session-bridge.js`：**63.0 KiB**
- **静态检查、打包与单元测试**（均退出码 `0`）：
  - `CI=1 npm --prefix plugins/dsh-acp-agents test && CI=1 npm --prefix plugins/dsh-acp-agents run check`：
    **342/342** 项通过（`fail 0`、`cancelled 0`、`skipped 0`）；`typecheck` 与 `scripts/build.mjs --check` 通过。
  - 回退验证：临时令 `hasAgentLifecycle` 返回 `false` 后，新增回归测试按预期失败（`createCalls` 为 `[]`，
    未走 `agents.create` 路径），其余 17 项通过，随后已还原。
  - `node tools/dsh-notices/cli.mts --check plugins/dsh-acp-agents`：通过（0 问题）。
  - `node tools/dsh-plugin-ts/check-inject.mts plugins/dsh-acp-agents`：通过（0 问题）。
  - `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`：`skeleton is complete`。
  - `node tools/check-md-links.mts plugins/dsh-acp-agents`：11 个 Markdown 文件，0 处断链或锚点错误。
  - `npm --prefix plugins/dsh-the-harness run test:unit`：**13/13** 项通过（`fail 0`）。
  - `npm pack --dry-run --json`：通过。
- **实机 Chromium E2E**（退出码 `0`，零 `consoleError` / 页面异常）：
  - [check-takeover-preset.mts](../fixtures/check-takeover-preset.mts)：
    - `[PASS] scenario-a: workspace default -> pre-turn composer switch -> native turn -> header switch`
    - `[PASS] scenario-b: standalone fallback to global default -> native turn -> header label`
    - 两种场景在接管前 ACP 会话与接管后原生回合下均正常渲染 `main` 检出与本地变更行，无「状态已停止更新」警告。

## 2026-12-25 纯插件全流程 ACP 原生界面融合

- **范围**：在不修改 DSH 本体（`DSH 0.4.0-alpha.1` / `cordis 4.2.2-alpha.3`）的前提下，
  移除独立 `acp-sessions` 主面板、`sidebar.panellist`「新 ACP 会话」入口、收起态快捷新建按钮、
  `collapsedNewButton` 设置、`acp.session.new`（`Mod+Shift+N`）快捷键、`AcpPlanDock` 及旧
  版 `hero-page.tsx` / `collapsed-new-session.tsx` / `composer-draft.ts` / `docs/hero-native-reuse-constraint.md`，
  并将交互式 ACP 会话全流程融入 DSH 原生「新会话」Hero、Lexical `InputBar` / `DraftEditor`、`TodoPanel`、
  `ContextMeter`、`conversation.blocks` 只读锁与 `conversation.approval.card`。
  同步确认方案 A：首条消息继承空白会话的工作区与有效工作目录（含 Worktree 检出路径），
  无存活 `Agent` 的空白会话原位接管，
  已被存活原生 `Agent` 持有的空白会话则新建 ACP 归属的原生 V4 `Session` 并平滑切换 `main.conversation`，
  避免旧 `Agent` 缓存 `phase.lastTurn === 0` 导致「由 DSH 接管」后写入重复 `turn: 1`。
  同步移除 `devDependencies` 中已不再使用的 `@miorin/dsh-voice-dictation` 并更新 `pnpm-lock.yaml`
  （`package.json` 保持 `0.2.4`）。
- **最终产物体积**（`scripts/build.mjs`）：
  - `index.js`：**6.8 KiB**
  - `client.js`：**238.1 KiB**
  - `client.settings.js`：**88.8 KiB**
- **静态检查与单元测试**（均退出码 `0`）：
  - `npm run check`（`DSH 0.4.0-alpha.1` / `cordis 4.2.2-alpha.3`）：**337/337** 项通过（`fail 0`、`cancelled 0`、
    `skipped 0`）；`typecheck`、`scripts/build.mjs --check`、`scripts/sync-types.mjs --check` 全部通过。
  - `node tools/dsh-notices/cli.mts --check plugins/dsh-acp-agents`：通过（0 问题）。
  - `node tools/dsh-plugin-ts/check-inject.mts plugins/dsh-acp-agents`：通过（0 问题）。
  - `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`：`skeleton is complete`。
  - `node tools/check-md-links.mts plugins/dsh-acp-agents`：11 个 Markdown 文件，0 处断链或锚点错误。
  - `npm --prefix plugins/dsh-the-harness run test:unit`：**13/13** 项通过（`fail 0`、`skipped 0`）。
- **浏览器夹具与一次性 Profile 实机 Chromium 验收**（均退出码 `0`，零 `consoleError` / 页面异常 / 日志错误）：
  - [check-activity-hub.mts](../fixtures/check-activity-hub.mts)：
    `Hub first` 与 `ACP first` 两种加载顺序均通过（504 条会话、2 条审批、`3→3→3→2→0` 计数、重连与销毁）。
  - [check-composer.mts](../fixtures/check-composer.mts)：浅色 `1366×860` 与深色 `390×844` 均通过。
  - [check-message-motion.mts](../fixtures/check-message-motion.mts)：`absent` 与 `installed`（含 `followup`、
    `long`、`reduced`、`disabled`、`enabledAgain`）均通过。
  - [check-takeover-preset.mts](../fixtures/check-takeover-preset.mts)：
    `scenario-a`（浅色三插件连续性）与 `scenario-b`（深色独立回退）均通过（`1 轮 1 步 → 2 轮 2 步`）。
  - 一次性 DSH Web Profile + 无头 Chromium 实机覆盖浅色/深色主题与 `1280×800` / `390×844` 视口：
    - 统一原生 Hero（`data-acp-hero-seat`）、分组「DSH 预设」与「ACP 智能体」下拉菜单、
      像素鲸背景与 `FishLogo` 完好、预加载/刷新芯片（`conversation.hero.options`）、
      无「新 ACP 会话」入口与 `acp.session.new`。
    - 嵌入 Lexical `DraftEditor`：`@` 与 `/` 触发正常、
      `Enter` 与 portal 到 `.trailing` 最右侧的 `[data-acp-primary]` 紧贴右缘（`heroPrimaryGap: 0`、
      `activePrimaryGap: 0`）、`1280×800` 与 `390×844` 均无水平溢出（`scrollWidth <= clientWidth`）、
      支持 `promptCapabilities.image` 时内联发送图片并回显，不支持时阻断发送并保留草稿。
    - 活跃会话：原生 `TodoPanel` 渲染计划、单一 `ContextMeter`（`19%`）、
      ACP 托管期间隐藏重复顶栏预设标签、`AcpQueueDock` 与 `Esc Esc`、两段式强杀按钮悬停呈红色、
      标准 2/4 选项走原生 `conversation.approval.card`（命令去重仅显示一次）、非标准 3 选项回退 `AcpApprovalDock`、
      `AcpQuestionDock` 收起/恢复条（标题去重）与提交、中控台内联胶囊与弹出审批面板，
      以及「由 DSH 接管」原位恢复原生 `InputBar` 与预设连续性。
- **验证期间捕获并已修复验证通过的 7 项缺陷**：
  1. `hero-seat.tsx` 未注入 `remote:agentPresets` 触发 `cannot get property "remote:agentPresets" without inject`：
     改为可选 `scope.inject(['remote', 'remote:agentPresets'], ...)` 并在 `package.json` `dsh.client.inject` 补齐
     `@deepseek-ai/dsh-api-remotes`。
  2. `session-styles.ts` 缺失 `.acp-hero-menu-item*` 样式导致预设名与描述挤在同一行且勾选图标不可见：
     补齐与原生 `PresetPicker` 对齐的 flex 纵向堆叠与右侧勾选布局。
  3. `session-styles.ts` 强制停止按钮悬停时仍为蓝色（`:hover:not(:disabled)` 优先级高于 `[data-force-stop]`）：
     排除 `[data-force-stop]` 并补齐红色悬停样式（浅色 `#ec1313`、深色 `#f25a5a`）。
  4. `native-takeover.tsx` 原生 `conversation.approval.card` 重复显示 `echo verify-perm`：
     `ApprovalPanel` 同时渲染 `description` 与按 `callId` 取得的 `command`，
     故在存在 `dshCallId` 时 `formatPermissionDescription` 省略 `entry.command`。
  5. `native-takeover.tsx` 最小化提问恢复条重复显示标题（`Target mode`）：当首题文案与标题相同时抑制预览文案。
  6. `input-integration.tsx` 的 `uploadsPendingText` 误因宿主后台图片上传失败阻塞本地 base64 图片发送：
     仅对 `attachment.kind === 'file'` 校验上传状态，图片附件直接读取本地文件编码。
  7. 浏览器夹具选择器与优先级修正：
     `fixtures/check-composer.mts`（隐藏标记 span 改用 `document.querySelector`、括号修正优先级、
     窄屏隐藏顶栏徽标改用存在性判断）与 `fixtures/check-message-motion.mts`（适配 `aria-label="新建会话"`）。
- **验证范围说明**：
  - `ctx.conversation.sendSession` 薄包装已通过代码审查与单元测试
    （[client-session.test.mts](../test/client-session.test.mts)）核验，
    未直接从 CDP 触发调用；轮次连续性通过实机页脚计数（`1 轮 1 步 → 2 轮 2 步`、
    `6 轮 10 步 → 7 轮 11 步`）与 [native-session-bridge.test.mts](../test/native-session-bridge.test.mts) 验证。
- **非阻塞后续事项**：
  - `390×844` 窄屏下折叠后的「由 DSH 接管」按钮仅显示 `↑`（`IconSendOutlineRegular`），紧邻盾牌与发送按钮，
    后续可考虑更换更清晰的图标。
  - `plugins/dsh-acp-agents/node_modules/@miorin/dsh-voice-dictation` 残留未使用的软链接（已从 `package.json`
    与 `pnpm-lock.yaml` 移除）。

## 2026-12-25 第二阶段深度瘦身（按需设置分包、CSS/JS 压缩与去重）

- **范围**：在不改变既有公开契约、`package.json` 版本号或外部行为的前提下，
  将详情页设置面板与 8 语 `settings` 词条拆分为按需分包 `client.settings.js`，
  开启内置 CSS 与 JS 压缩，清理已退场路线一遗留的 `ui-chat` 折叠策略镜像与死代码，
  收敛宿主与客户端重复模板，并同步更新 [CHANGELOG.md](../CHANGELOG.md)、
  [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) 与 [DESIGN.md](../DESIGN.md)。
- **实现**：
  - **按需设置分包与产物压缩**（[settings-chunk.ts](../src/client/settings-chunk.ts)、
    [index.tsx](../src/client/index.tsx)、[locale.ts](../src/client/locale.ts)、
    [build.mts](../scripts/build.mts)、[build.test.mts](../test/build.test.mts)、
    [settings.test.mts](../test/settings.test.mts)）：
    - 新增 `client.settings.js`（写入 `.gitignore` 与 `package.json` `files`），
      经 `require.async('./client.settings.js')` 在 `view === 'page'` 时懒加载 `AcpSettingsPanel`
      与 8 语 `settings` 词条，启动期 `client.js` 不再打包设置表单、编辑弹窗、预设目录、
      `config.ts` 或 `@miorin/dsh-plugin-knobs-ui`。
    - `clientLocaleTrimPlugin` 按 `'main'` / `'single'` / `'settings'` 三种模式裁剪词条，
      并新增 `clientCssMinifyPlugin` 压缩 `session-styles.ts` 内联样式；
      同步补充 `test/build.test.mts` 分包断言与 `test/settings.test.mts` 懒注册断言。
    - 移除空的 `src/client/voice` 目录，并为 `src/client/locale.ts` 的 8 语 JSON 导入补齐 `with { type: 'json' }`、
      删除未使用的 `ChatT` 类型。
  - **客户端死代码清理与结构去重**（[presentation-policy.ts](../src/client/presentation-policy.ts)、
    [settings.tsx](../src/client/settings.tsx)、[agent-editor.tsx](../src/client/agent-editor.tsx)、
    [review-panel.tsx](../src/client/review-panel.tsx)、[permission-review.tsx](../src/client/permission-review.tsx)、
    [question-review.tsx](../src/client/question-review.tsx)、[session-composer.tsx](../src/client/session-composer.tsx)、
    [session-store.ts](../src/client/session-store.ts)）：
    - 删除 `presentation-policy.ts` 中未再使用的 `@deepseek-ai/dsh-client-ui-chat` `TranscriptViewPolicy` 镜像及配套
      类型/运行时函数，仅保留 `@deepseek-ai/dsh-client-ui-conversation` 的 `busyEnter` / `resolveSubmitMode` 规则；
      同步更新 [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md)。
    - 在 `settings.tsx`、`agent-editor.tsx`、`review-panel.tsx`、`permission-review.tsx`、`question-review.tsx`、
      `session-composer.tsx` 与 `session-store.ts` 提取共享请求/状态/表单/选项/集合辅助函数，
      消除重复样板并保持原有 DOM、无障碍属性与交互语义。
  - **宿主去重与死代码清理**（[presets.ts](../src/lib/presets.ts)、[runtime-settings.ts](../src/lib/runtime-settings.ts)、
    [session-manager.ts](../src/lib/session-manager.ts)、[native-session-bridge.ts](../src/lib/native-session-bridge.ts)、
    [delegation.ts](../src/lib/delegation.ts)、[tool.ts](../src/lib/tool.ts)）：
    - 删除无调用方的 `findAcpPreset`，在 `native-session-bridge.ts`、`delegation.ts`、
      `tool.ts` 与 `runtime-settings.ts` 复用 `acp-core.ts` 导出的 `isRecord`（`elicitation.ts` 已复用，无需改动）。
    - 在 `runtime-settings.ts` 收拢配置克隆、记录相等比较、远端 MCP schema 与补丁分支；
      在 `session-manager.ts` 收拢进程构造参数、工作区目录校验、进程绑定、配置档查找、唤醒空闲检查、
      取消回合结案、在线交互接收、扩展更新派发与标题同步逻辑。
  - **文档与版权声明**（[CHANGELOG.md](../CHANGELOG.md)、[THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md)、
    [DESIGN.md](../DESIGN.md)、[VERIFICATION.md](VERIFICATION.md)）：
    - 在 `CHANGELOG.md` 的 `## Unreleased` 顶部补齐全部 P0-P2 协议、非阻塞删除、schema 校验、`acp_tool` 延迟发布、
      `contentBlockText`、`isAcpOwned`、8 语收敛、`client.settings.js` 分包与 CSS/JS 压缩条目。
    - `THIRD-PARTY-NOTICES.md` 将 `presentation-policy.ts` 的引用来源更新为 `@deepseek-ai/dsh-client-ui-conversation`
      （`busyEnter` / `resolveSubmitMode`）。
    - `DESIGN.md` 同步补充 `client.settings.js` 按需加载与内置 CSS/JS 压缩说明。
- **验证与指标**：
  - 单元测试（`npm test`）：**345/345** 项通过（`fail 0`、`cancelled 0`、`skipped 0`、
    `todo 0`；已同步更新 [client-activity.test.mts](../test/client-activity.test.mts) 启动期词条断言与
    [client-session.test.mts](../test/client-session.test.mts) 压缩 CSS 断言）。
  - `src/` 代码行数（`find src -type f | sort | xargs wc -l`）：
    **51** 个文件 / **27,317** 行（移除空目录 `src/client/voice`，新增 `src/client/settings-chunk.ts`；
    较原始基线 `28,022` 行减少 `-705` 行 / `-2.52%`，较第一阶段 `27,824` 行减少 `-507` 行 / `-1.82%`）。
  - 客户端产物体积（`wc -c`，UTF-8 字节）：
    - 启动主包 `client.js`：
      **335,725** 字节 / **327.86 KiB**（较原始基线 `797,805` 字节 / `779.11 KiB` 减少 `-462,080` 字节 / `-57.92%`，
      较第一阶段 `746,837` 字节 / `729.33 KiB` 减少 `-411,112` 字节 / `-55.05%`）。
    - 按需设置包 `client.settings.js`：**100,092** 字节 / **97.75 KiB**。
    - 两者合计：**435,817** 字节 / **425.60 KiB**（较原始基线减少 `-361,988` 字节 / `-45.37%`，
      较第一阶段减少 `-311,020` 字节 / `-41.64%`）。
  - 全量静态检查、打包检查、同级插件兼容性检查与产物审计（退出码均为 `0`）：
    - `DSH_INSTALL_DIR="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh"` +
      `DSH_NODE_EXECUTABLE="/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"` 运行
      `npm run check`（匹配 `DSH 0.4.0-alpha.1 / cordis 4.2.2-alpha.3`，`345/345` 单测、
      `tsc`、`build.mjs --check` 与 `sync-types.mjs --check` 通过）。
    - `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`、
      `node tools/dsh-notices/cli.mts --check plugins/dsh-acp-agents`、
      `node tools/dsh-plugin-ts/sync-template.mts --check`、
      `node tools/check-md-links.mts plugins/dsh-acp-agents` 与 `docs/scripts/reflow md --check` 全部通过。
    - `npm pack --dry-run` 列出 **53** 个文件（压缩 `460.4 kB` / 解压 `1.4 MB`），
      确认同时包含 `client.js` 与 `client.settings.js`，`package.json` 版本号保持 `0.2.4`。
    - 同级插件兼容性测试 `node --test plugins/dsh-the-harness/test/acp-bridge.test.mts`
      与产物审计通过（`src/client/voice` 已删除，
      `client.js` 保留 `require("@deepseek-ai/dsh-client-ui-primitives")` 与 `require.async('./client.settings.js')`，
      已排除设置词条与宿主专用键，`client.settings.js` 含 `chunk: 'client.settings.js'`）。
  - 本轮变更未执行真实外部厂商 CLI 或无头浏览器端到端验证。

## 2026-12-25 P0-P2 ACP v1 协议补强、代码精简与设计文档清理

- **范围**：补齐 ACP v1 布尔配置能力、超时取消、启动期入站处理、接管/删除非阻塞远端回收、
  提问 schema 分类、交互式空字符串推理档位偏好、延迟 `acp_tool` 发布与内容块投影，同时收敛重复配置校验、
  8 语词条、`AcpSessionManager` 运行时槽位、审批/提问面板及已退场路线一文档。
- **实现**：
  - **协议与配置**（[acp-core.ts](../src/lib/acp-core.ts)、[acp-session.ts](../src/lib/acp-session.ts)、
    [acp.ts](../src/lib/acp.ts)、[elicitation.ts](../src/lib/elicitation.ts)、
    [config.ts](../src/lib/config.ts)、[runtime-settings.ts](../src/lib/runtime-settings.ts)）：
    - `initialize` 始终声明 `clientCapabilities.session.configOptions.boolean: {}` 并解析
      `agentCapabilities.promptCapabilities`（`image`、`audio`、`embeddedContext`）。
    - `AcpConnection.request` 支持 `AbortSignal`，超时或取消时发出 `$/cancel_request` 并清理 `pending` 条目；
      `session/resume` 始终发送 `mcpServers`（含 `[]`）；
      启动期入站 `elicitation/create` 与 `session/request_permission` 直接拒答/取消而不返回 `-32601`。
    - `elicitation/create` 将未知非空属性类型及非选项数组以 `unsupported-property` 拒答，
      `empty-confirm` 仅限空 `properties`，畸形 schema 返回 `-32602`（`bad-schema`）。
    - 新增 `contentBlockText` 将 `resource`、`resource_link` 与媒体 `ContentBlock` 投影为可读文本，
      并在 `extractToolFields` 提取 SDK 1.4.0 `ToolCall.name`。
    - 移除死代码 `AcpSessionProcess.prototype.listSessions`，合并并行 `options`/`rawOptions` 数组，
      导出 `PROFILE_KEYS` 供客户端与 `runtime-settings.ts` 复用。
  - **会话宿主与伴侣服务**（[native-session-bridge.ts](../src/lib/native-session-bridge.ts)、
    [session-manager.ts](../src/lib/session-manager.ts)、[session-schema.ts](../src/lib/session-schema.ts)、
    [companion.ts](../src/lib/companion.ts)）：
    - `release()` 与 `delete()` 严格按 `canDeleteSession === true` 判定远端回收（缺失字段的历史记录不冷启动 CLI）：
      存活空闲会话复用既有管道同步发送 `session/delete`，已休眠或强制停止的会话改为后台异步回收且不阻塞界面，
      由 `dispose()` 统一等待收尾。
    - 交互式推理档位偏好支持保存 agent 广告的 `""`（静态 `profile.sessionOptions` 仍拒绝空字符串或纯空白）。
    - `NativeSessionBridge` 推迟空参数 `pending` `acp_tool` 发布，直至 `tool_call_update`、
      `elicitation/create` 或回合收尾补齐参数与语义。
    - `acpSessions` 伴侣服务新增可选 `isAcpOwned?(id: string): boolean`（与宿主 `agent/pre-step` 拦截一致）；
      `AcpSessionManager` 收拢进程启动/重放逻辑并整合瞬态状态为 `SessionRuntimeSlot`。
  - **客户端与 8 语词条**（`locale/*.json`、[settings-locales.ts](../src/client/settings-locales.ts)、
    [build.mts](../scripts/build.mts)、[agent-editor.tsx](../src/client/agent-editor.tsx)、
    [review-panel.tsx](../src/client/review-panel.tsx)、[permission-review.tsx](../src/client/permission-review.tsx)、
    [question-review.tsx](../src/client/question-review.tsx)、[session-styles.ts](../src/client/session-styles.ts)）：
    - 8 语设置词条统一迁入 `locale/*.json` 单一来源；浏览器包构建时裁剪宿主专用 `meta` 与非客户端 `command` 键，
      并开启语法/空白压缩。
    - `agent-editor.tsx` 复用 `src/lib/config.ts` 的校验器；
      抽离共享 `review-panel.tsx` 并收敛问答表单子组件（`session-styles.ts` 经核对 168 个 `.acp-*` 类无孤立样式，
      未作改动）。
  - **文档**：[DESIGN.md](../DESIGN.md)、
    [README.md](../README.md) 与 [README.zh.md](../README.zh.md) 清理全部路线一残留段落（含过渡表述、三选一交接表、
    `/transfer`、会话标签栏及 `version: 1` `kind: 'wake'`），统一为路线二原生会话架构并同步上述协议与契约变化。
- **验证与指标**：
  - `npm test`（`build` + `node --test`）：**344/344** 项单元测试通过（`fail 0`、`cancelled 0`、`skipped 0`、
    `todo 0`，耗时 `1653.6 ms`；较基线 `331` 净增 `+13`）。
  - `src/` 代码行数（`50` 个文件，`find src -type f | sort | xargs wc -l`）：
    **27,824** 行（较基线 `28,022` 行减少 `-198` 行 / `-0.71%`）。
  - `client.js` 产物体积（`wc -c`）：**746,837** 字节 / **729.33 KiB**（较基线 `797,805`
    字节 / `779.11 KiB` 减少 `-50,968` 字节 / `-49.77 KiB` / `-6.39%`）。
    产物审计确认保留 `require("@deepseek-ai/dsh-client-ui-primitives")` 与 `command.hint`，已裁剪 `meta.title`、
    `meta.detail` 与 `subcommands`。
  - 全部静态与打包检查通过（退出码均为 `0`）：
    - `DSH_INSTALL_DIR="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh"` +
      `DSH_NODE_EXECUTABLE="/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"` 运行
      `npm run check`（`build:tools`、`build:types`、`test:unit` 344/344、`typecheck`、
      `scripts/build.mjs --check`、`scripts/sync-types.mjs --check` 匹配 `DSH 0.4.0-alpha.1 / cordis 4.2.2-alpha.3`）。
    - `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`（`skeleton is complete`）。
    - `node tools/dsh-notices/cli.mts --check plugins/dsh-acp-agents`（`1/1 repositories pass notice checks (0 issues, 0 env errors)`）。
    - `node tools/check-md-links.mts plugins/dsh-acp-agents`（12 个 Markdown 文件，0 断链）。
    - `docs/scripts/reflow md --check`（覆盖 `DESIGN.md`、`README.md`、`README.zh.md`、`docs/VERIFICATION.md`）。
    - `npm pack --dry-run`（`52` 个文件，压缩 `503.3 kB` / 解压 `1.7 MB`；
      沙箱内附 `--userconfig=/dev/null --cache=/tmp/npm-cache --ignore-scripts`）。
  - 验证过程中发现 [question-review.tsx](../src/client/question-review.tsx) 存在重复 `snapshot` 声明（`TS2451`），
    已修复后重跑通过上述全部检查。
  - 本轮变更未执行真实外部厂商 CLI 或无头浏览器端到端验证。

## 2026-12-25 ACP v1 细节缺口补齐（权限上下文与回退、`StopReason`、`$/cancel_request`、`session_info_update`）

- **范围**：补齐调研报告中剩余的 4 项协议细节缺口，不改变既有有意排除项与可选特性边界。
- **实现**：
  - [acp-core.ts](../src/lib/acp-core.ts) 与 [acp-session.ts](../src/lib/acp-session.ts)：
    - `AcpConnection` 向 `onRequest` 传递原始 JSON-RPC `id` 并保证单请求 `respond` 幂等。
    - 缓存最近 512 条 `tool_call` / `tool_call_update` 字段，
      最小化 `session/request_permission`（仅含 `toolCallId`）自动合并缓存的标题、类型、
      命令、差异与详情（内联字段优先）。
    - 处理入站 `$/cancel_request`（含 `deferPermissionMicrotask: true` 预派发竞态），
      以 `-32800`（`Request cancelled`）应答，
      清理待决权限/提问并回调 `onPermissionCancelled` / `onElicitationCancelled`，不向 `onExtension` 泄露；
      忽略未知或已结算 `requestId`。
  - [native-session-bridge.ts](../src/lib/native-session-bridge.ts)、
    [session-manager.ts](../src/lib/session-manager.ts)、
    [session-protocol.ts](../src/lib/session-protocol.ts) 与 [session-store.ts](../src/client/session-store.ts)：
    - 交互式 `sessionPermission: 'allow' | 'reject'` 改为复用 `findPermissionOption`（`*_once` →
      `*_always` → `cancelled`）。
    - 全部 5 种 ACP v1 `StopReason` 映射至原生 V4 `turn/end`（`end_turn` → `completed`、
      `cancelled` → `aborted/user`、`max_tokens` → `max-tokens`、`refusal` → `error/ACP_REFUSAL`、
      `max_turn_requests` → `error/ACP_MAX_TURN_REQUESTS`），非正常结束保持进程 `idle`，
      摘要广播 `stopReason`，客户端追问队列在任意非 `end_turn` 停止原因下暂停自动发送。
    - `session_info_update` 支持未固定标题时 `title: null` 回退至首条非插话用户消息首行（配单调 `titleSeq` 防止异
      步回退覆盖用户重命名），并同步解析合法 ISO 8601 `updatedAt`（含 `attachExternalSession` 重放阶段），
      忽略 `null` 与非法时间串。
- **验证**：
  - 扩充 `test/acp-session.test.mts`、`test/acp.test.mts` 与 `test/client-ownership.test.mts`（均含正反用例）：
    - `npm test`：**331/331** 项单元测试通过（`fail 0`、`skipped 0`）。
    - `DSH_INSTALL_DIR="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh"` +
      `DSH_NODE_EXECUTABLE="/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"` 运行 `npm run check`：
      通过（见本轮最终输出）。
  - 本轮变更未执行真实外部厂商 CLI 或无头浏览器端到端验证。

## 2026-12-25 ACP v1 协议完整度补齐（生命周期、工作区附加目录、MCP 与运行模式）

- **范围**：对照 `@agentclientprotocol/sdk@1.4.0` `schema.json` 与 `@deepseek-ai/dsh-acp`
  （详见工作区 `research/acp-plugin/2026-12-25-acp-v1-completeness/report.md`），
  在保留未提交 `elicitation` 改动的前提下补齐 Stable ACP v1 能力；`authenticate`、`logout`、
  非会话类额外 `initialize` 能力与独立外部 `session/list` 界面列表按决定有意排除。
- **实现**：
  - [config.ts](../src/lib/config.ts)、
    [acp-core.ts](../src/lib/acp-core.ts) 与 [acp-session.ts](../src/lib/acp-session.ts)：
    - 修复 `session/set_config_option` 布尔值缺少 `type: 'boolean'`，扩展 `sessionOptions` 支持 `string | boolean`。
    - 兼容顶层 `modes`（`SessionModeState`）与 `session/set_mode`（在 `configOptions` 缺失 `mode` 时自动
      合成并在 `config_option_update` / `current_mode_update` 中保持同步，豁免 `strictConfigReceipt`）。
    - 新增 `session/resume`（交互续聊 `'suppress'` 优先使用，支持仅广告 `resume` 的 agent）、
      限时 `session/close`（非强制 `dispose` 且未删远端时发送）、
      `session/delete` 与静态 `listExternalSessions` / `deleteExternalSession`。
    - 新增 `additionalDirectories` 规范化/去重/能力校验（自动从 `workspaceRegistry.environments` 读取多
      根工作区附加目录，`ask_acp` 显式非空参数强制校验）与双层 `mcpServers`（`stdio` 线上省略 `type`，
      `http`/`sse` 按 `mcpCapabilities` 校验，`env`/`headers` 统一序列化为 `{ name, value }[]`）。
  - [runtime-settings.ts](../src/lib/runtime-settings.ts)、[session-manager.ts](../src/lib/session-manager.ts)、
    [session-routes.ts](../src/lib/session-routes.ts)、[companion.ts](../src/lib/companion.ts)、
    [native-session-bridge.ts](../src/lib/native-session-bridge.ts) 与 [host/index.ts](../src/host/index.ts)：
    - 新增默认开启的 `deleteRemoteOnReleaseOrArchive` 开关；`workspace/session-stop` 仅断开进程，
      `workspace/session-archived` 与成功完成 `bridge.releaseToDsh` 后（并置 `canDeleteSession = false` 防
      重复删除）best-effort 调用 `session/delete`，显式 `delete` 始终尝试远端删除。
    - 开放 `GET /api/acp-agents/sessions/external`、`acpSessions.listExternalSessions` /
      `acpSessions.attachExternalSession` 与 `attach_external`（`'replay'` 合并连续 `user_message_chunk` 写入 V4 事件；
      仅 `resume` 时创建 0 回合空会话；拒绝重复挂载同一外部 `acpSessionId`）。
    - 在 `StagedRuntime` 快照 `mcpServersSnapshot`，全局 `mcpServers` 变更时自动回收空闲预加载 Hero 客户端。
  - [settings.tsx](../src/client/settings.tsx)、[agent-editor.tsx](../src/client/agent-editor.tsx) 与 8 语词典：
    新增 `deleteRemoteOnReleaseOrArchive` 开关、全局与单智能体 `mcpServers` JSON 编辑器、
    无损布尔/字符串 `sessionOptions` 表单/JSON 往返、MCP 摘要预览，
    并在复制可分享 JSON 时同时脱敏 `profile.env` 与 MCP `env`/`headers`。
- **验证**：
  - 扩充 `test/config.test.mts`、`test/acp-session.test.mts`、`test/acp.test.mts`、`test/tool.test.mts`、
    `test/host.test.mts`、`test/companion.test.mts` 与 `test/settings.test.mts`（均配对合法与拒绝/异常用例）：
    - `npm test`：**325/325** 项单元测试通过（含原有 `elicitation` 全部用例）。
    - `DSH_INSTALL_DIR="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh"` +
      `DSH_NODE_EXECUTABLE="/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"` 运行 `npm run check`：
      通过（`build:tools`、`build:types`、325/325 单测、`tsc`、`build.mjs --check`、
      `sync-types.mjs --check` 匹配 `DSH 0.4.0-alpha.1 / cordis 4.2.2-alpha.3`）。
    - `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`：通过。
  - 本轮变更未执行真实外部厂商 CLI 或无头浏览器端到端验证；
    所有协议线格式与 UI 行为由 `fixtures/fake-agent.mts` 及 `react-test-renderer` 组件测试覆盖。

## 2026-12-25 ACP 表单提问（`elicitation/create`）与原生问答转录复用

- **问题**：此前交互式 ACP 会话未声明 `clientCapabilities.elicitation.form`，非权限 RPC 直接返回 `-32601`，
  `NativeSessionBridge` 将 `ask_question` 工具调用落盘为普通 `acp_tool`，前端仅实现权限审批而无结构化问答 UI。
- **实现**：
  - [acp-core.ts](../src/lib/acp-core.ts) 与 [acp-session.ts](../src/lib/acp-session.ts)：
    仅在交互式会话（`enableFormElicitation: true`）声明 `clientCapabilities.elicitation.form: {}`，
    单次委派（`ask_acp` / `/acp-<profile>`）省略该能力并直接返回 `{ action: 'decline' }`。
    `sessionPermission` 永不自动代答提问；取消、断开或异常退出时以 `{ action: 'cancel' }` 结案。
  - [elicitation.ts](../src/lib/elicitation.ts)：新增纯编解码与提问工具输入归一化模块，
    分离 ACP wire 值与剥离 `(Recommended)` / `（推荐）` 的展示文案，支持伴随自定义字段配对与哨兵选项移除、
    开放联合分支、多选数量与文本/数值边界校验、安全正则匹配及空对象确认；
    `dshAnswers` 统一规范化为 ` (Recommended)` 以严格匹配 `dshQuestions` 标签。
  - [native-session-bridge.ts](../src/lib/native-session-bridge.ts)、[release-policy.ts](../src/lib/release-policy.ts)、
    [session-manager.ts](../src/lib/session-manager.ts) 与 [session-schema.ts](../src/lib/session-schema.ts)：
    新增 `action: 'question'` 接口、插话 `409` 与 `pending-questions` 接管阻塞校验；
    将提问工具与单/多轮 `elicitation/create`（含工具批次屏障延迟与顺序多请求重键）映射为标准 V4 `ask_user_question`
    事件（`{ answers }` / `ASK_CANCELLED` / `ASK_ABORTED`）。
  - [question-review.tsx](../src/client/question-review.tsx)、
    [native-takeover.tsx](../src/client/native-takeover.tsx)、[session-hub.tsx](../src/client/session-hub.tsx)、
    [session-styles.ts](../src/client/session-styles.ts) 及 8 语言词条：
    将 `AcpQuestionItem` 收敛为判别联合（`select` / `boolean` / `text` / `number`），
    由统一的 `useQuestionController` 与按 `AcpSessionStore` 自动回收的草稿注册表驱动无中
    控台独立 `AcpQuestionDock`（支持单选自动翻页、`Enter` 推进/提交、纯输入题首展聚焦、
    最小化保留题目与 `field-sizing: content`）与有中控台 `QuestionNotice`（响应式草稿摘要）+ `QuestionReview`
    锚定面板（补齐 `<label onClick>` 控制转发、修复实时校验文案展示并复用 `:has(:checked)` 精简样式），
    向 `uiSession.registerPendingInteraction` 发布纯 `kind: 'question'` 令牌（同会话有审批时审批优先）。
- **验证**：
  - **真实 `agy acp` 协议探测**：通过编译后的 `lib/acp-session.js` 连接 `/opt/homebrew/bin/agy acp`（`1.5.26`），
    确认握手发送 `clientCapabilities.elicitation.form: {}` 后真实收到 `elicitation/create`（`mode: 'form'`，
    `toolCallId` 关联，`q1` 为 `{ const: '1', title: '(Recommended) Blue' }` / `{ const: '2', title: 'Green' }`
    的 `oneOf` 搭配 `q1_other` 伴随文本字段且省略 `required`）。
    `lib/elicitation.js` 零改动完成解析与配对，回传 `{"action":"accept","content":{"q1":"1"}}` 后，
    `agy acp` 正常完成工具调用并回复 `Blue`（`stopReason: "end_turn"`）。
  - **无头 Chrome 实机 Web E2E**（一次性 `DSH_HOME`、`@miorin/dsh-plugin-shots`、
    本地假 stdio ACP 脚本复刻 `agy acp` 线格式，零异常、零控制台错误）：
    - `standalone` 亮色主题：`AcpQuestionDock` 正常停靠无横向溢出，
      预选推荐项「方案甲」并提交，agent 收到 `{"action":"accept","content":{"q1":"1"}}`，
      对话流直接渲染 DSH 原生 `AskQuestionRow` / `AskQuestionCard`（`[data-tool="ask_user_question"]`，
      `提问 · 等待回答` → `选择目录结构 / 方案甲 (Recommended)`），不再出现原始 `acp_tool · Run ask_question`。
    - `dsh-activity-hub` 暗色主题：隐藏独立 dock，中控台展示「待回答 · 待回答 1 项」行，
      `ComposerNotice` 使用 brand 配色；待 `InteractionPanel` 入场动画解除 `.diu-actions` 的 `inert` 后，
      真实指针点击选项文字 `<label>`（先切「方案乙」再切回「方案甲」）并提交成功，中控台恢复「空闲保活」，
      对话流同样渲染原生 `AskQuestionCard`。
  - **单元与契约测试**：新增 [elicitation.test.mts](../test/elicitation.test.mts)（含 `agy acp` `1.5.26` 实测载荷
    回归）与 [question-review.test.mts](../test/question-review.test.mts)（含真实指针 `<label>` 点击转发、
    非法整数实时错误提示、单选自动翻页、`Enter` 推进、最小化保留题目、草稿摘要响应与过期草稿回收），
    并扩展 `acp.test.mts`、`acp-session.test.mts`、`native-session-bridge.test.mts`、
    `release-policy.test.mts` 及既有客户端夹具；当前全量 325 项单元测试、`npm run check`、`dsh-notices`、
    `new-dsh-plugin`、`check-md-links`、`reflow md --check` 与 `npm pack --dry-run --json` 全部通过。

## 2026-12-21 会话告一段落接管入口与顶栏原生 `AgentPresetLabel` 徽标

- [native-takeover.tsx](../src/client/native-takeover.tsx)、[session-actions.tsx](../src/client/session-actions.tsx)、
  [session-composer.tsx](../src/client/session-composer.tsx) 与 [session-styles.ts](../src/client/session-styles.ts)：
  - 当 ACP 会话告一段落（`hasSession` 为真、无运行/启动/取消/待审批/排队/在途阻塞项，
    且未显示只读或恢复失败主按钮）时，输入区底栏展示可感知的「由 DSH 接管」按钮（`data-acp-release="dock"`），
    点击复用 `AcpSessionDialogs` 的 `ReleaseDialog`；运行中、待审批、排队、未启动或已有恢复横幅时自动隐藏不重复。
  - `AcpNativeComposer`（`resolveConversationView`）、
    `AcpHeaderActions` 与 `AcpSessionDialogs` 统一按 `currentConversation` 取最新 `revision`，
    避免 `state` 推送先于 `conversation` 详情到达时被旧 `active` 遮盖。
  - 顶栏 `ACP · <profile>` 对齐原生 `AgentPresetLabel` 视觉结构（22px 高度、
    无边框 `var(--dsw-alias-fill-tsp-secondary)`、`var(--dsw-radius-xs)`、`var(--dsw-alias-label-tertiary)`、
    `IconAgentPresetOutlineRegular` 14px、180px 省略与 `@container (max-width: 540px)` 自动隐藏，空闲静默、
    仅在运行/待审批/出错时附加 6px `StateDot`），并合并已接管/活跃态渲染路径。
- [client-session.test.mts](../test/client-session.test.mts) 补齐空闲显示/点击确认、
  运行中/未启动/待审批/恢复横幅隐藏与顶栏原生样式及 `StateDot` 显隐用例；
  一次性重新构建后执行 `npm run check`（284 项单元测试、`tsc`、`build.mjs --check`、`sync-types.mjs --check`）、
  `node tools/new-dsh-plugin/cli.mts --check`、`node tools/check-md-links.mts` 与 `reflow md --check` 全部通过。
- 本条目未在真实浏览器/桌面端做浅深主题目视对比，UI 行为由 jsdom 组件测试验证。

## 2026-12-21 会话界面原生化改造与代码精简

针对 DSH `0.3.0-rc.4` 在不修改宿主本体的前提下落地四项原生化改进，并完成一轮代码精简：

1. **原生 `ctx.contextMenus` 与单一弹窗宿主**：[session-actions.tsx](../src/client/session-actions.tsx) 向
   `contextMenu.icon` 注册图标并向 `ctx.contextMenus` 注册 `sessionHeader`（接管/唤醒/断开/重命名/删除）、
   `session`（仅 ACP 专属的接管/唤醒/断开，避免与侧栏原生重命名/归档重复）与 `acpProcess`（中控台进程行）；
   [native-takeover.tsx](../src/client/native-takeover.tsx) 将顶栏 `ACP · <profile>` 收敛为只读状态徽标（带悬停运
   行时提示），[session-hub.tsx](../src/client/session-hub.tsx) 经原生 `contextMenus.open` 打开进程菜单，
   删除 `src/client/session-menu.tsx`（196 行）及两处重复的重命名/删除/接管 `<Modal>`，
   统一收拢到 `shell.overlay` 的 `AcpSessionDialogs`。
2. **Web/Linux 56px 收起窄栏迁入 `sidebar.session.action` HOC 槽位**：`src/client/collapsed-new-session.tsx`
   （已于原生 UI 融合改造中退场）新增 `AcpRailNewButton` 接入官方 `sidebar.session.action` 槽位，
   `AcpCollapsedNewButton`（`shell.overlay`）仅在 Desktop `header-seat` / `windows-caption` 激活，
   纯 Web 路径零 `MutationObserver` 与 DOM portal。
3. **桥接真实模型 ID、`request/context` 与 `assistant/message.usage`**：[acp-core.ts](../src/lib/acp-core.ts) 新增
   严格校验的 `readTokenUsage`（兼容未缓存与总输入口径并满足 `dsh-token-meter` 的 `normalizeUsage` 约束，
   拒绝负值、小数、矛盾或残缺统计）；[session-manager.ts](../src/lib/session-manager.ts)
   与 [native-session-bridge.ts](../src/lib/native-session-bridge.ts) 同步写入实际协商模型 ID、
   去重 `request/context` 与回合闭合 `assistant/message.usage`。
4. **修复运行中 ACP 会话 `Esc Esc` 停机快捷键冲突 + 原生 `StateDot`**：
   [shortcut.ts](../src/client/shortcut.ts) 的 `attachAcpStopShortcut` 在 `document` 冒泡阶段拦截运行
   中 ACP 会话的 `Esc Esc`（先于 `window` 级 `dsh-client-shortcuts`，避免误发原生 `session/cancel`，
   支持两段式取消/强杀并遵循 `shortcuts.stopSequenceMs`，非 ACP、空闲、待审批与弹窗打开时原样透传）；
   [activity-view.tsx](../src/client/activity-view.tsx) 用原生 `StateDot` 替代手绘 `::before` 圆点。

- 单元测试与检查：
  - [client-session.test.mts](../test/client-session.test.mts)、
    [client-shortcut.test.mts](../test/client-shortcut.test.mts)、
    [client-activity.test.mts](../test/client-activity.test.mts)、
    [native-session-bridge.test.mts](../test/native-session-bridge.test.mts) 与
    [acp-session.test.mts](../test/acp-session.test.mts) 补齐四项正反用例。
  - `npm test` 与 `npm run check`（钉住 `DSH 0.3.0-rc.4 / cordis 4.2.1`）：284 项单元测试全部通过，
    `tsc` 类型检查、23 项构建产物一致性与 DSH 类型钉住检查均通过。
  - `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents` 与
    `node tools/check-md-links.mts plugins/dsh-acp-agents` 均通过，`docs/scripts/reflow md --check` 无格式差异。
- 本条目未做真实浏览器与桌面端的浅色/深色主题、窄屏布局与实机按键目视对比；
  上述 UI 交互由 jsdom 组件测试与内存原生会话夹具验证。

## 2026-12-21 新建 ACP 会话快捷键（`acp.session.new`）

[shortcut.ts](../src/client/shortcut.ts) 在宿主提供可选 `shortcuts` 服务时注册 `acp.session.new` 命令，
桌面端（`desktop:macos` / `desktop:windows` / `desktop:linux`）默认绑定 `Mod+Shift+N`，
Web 端默认留空；默认键冲突时自动回退为 `defaults: {}` 保持可在「设置 → 快捷键」重新绑定。
[index.tsx](../src/client/index.tsx)、
`src/client/hero-page.tsx` 与 `src/client/collapsed-new-session.tsx` 联动切至 `acp-sessions` 准备页、
聚焦输入框（已在框内时保留光标，弹窗背后不抢焦点），
并实时向收起态「新建 ACP 对话」按钮的 `Tooltip` 与 `aria-keyshortcuts` 同步有效按键（未绑定、冲突或无效时省略）。

- [client-shortcut.test.mts](../test/client-shortcut.test.mts) 使用 DSH 真实协议校验器 `parseShortcutDefinitions`
  / `effectiveShortcuts` / `presentBinding`（与原生 `session.new` 同台校验）及 jsdom 组件测试，
  验证桌面端三平台默认绑定、Web 三平台默认留空与自定义覆写、弹窗透传、`sessions: false`（HTTP 404）阻塞、
  冲突回退与无 `shortcuts` 服务降级、Hero 首次挂载与重复触发聚焦、光标保留、收起态按钮 Tooltip/ARIA 实时同步与卸载清理。
- `npm run check`（钉住 `DSH 0.3.0-rc.4 / cordis 4.2.1`）：279 项单元测试全部通过，`tsc` 类型检查、
  23 项构建产物一致性与 DSH 类型钉住检查均通过；`npm pack --dry-run --json` 打包清单包含 52 个文件。
- `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents` 与
  `node tools/check-md-links.mts plugins/dsh-acp-agents`（12 个 Markdown 文件）均通过，
  `docs/scripts/reflow md --check` 无格式差异。
- 本条目未做真实桌面端或浏览器的手动按键与目视对比，UI 交互由协议校验与 jsdom 组件测试验证。

## 2026-12-21 「由 DSH 接管」前置条件校验与确认面板

[release-policy.ts](../src/lib/release-policy.ts) 定义共享的前置条件谓词与阻塞原因：
启动中、运行中、取消中、有待审批请求、有排队追问或另一项会话操作在途时，不允许直接接管。
Host 的 `release` 动作在非强制请求上执行同一校验，只有显式带 `force: true` 才绕过；
Client 的底栏输入区不再显示接管按钮，顶栏菜单、中控台菜单与只读恢复提示条共用确认面板，
不安全时仅显示阻塞列表和独立的「强制接管」操作。

- `npm run check`：272 项单元测试全部通过，包含新增的前置条件策略、Host 拒绝/强制、
  客户端强制交互与 store force 参数用例；`tsc` 类型检查、构建产物一致性与 DSH 类型钉住检查均通过。
- `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents` 通过 manifest、语法、patch、8 种语言与图标检查。
- `node tools/check-md-links.mts plugins/dsh-acp-agents` 检查 12 个 Markdown 文件，无断链。
- 本条目未做真实浏览器中的浅色/深色主题、窄屏布局与键盘焦点目视对比；上述 UI 交互仅由 jsdom 组件测试验证。

## 2026-12-21 新建页接入可选的输入消息转场

[message-motion.ts](../src/client/message-motion.ts) 以结构化方式读取 `dsh-first-message-motion`
（界面名「输入消息转场」/ `Sent message motion`）的 v1 服务，本插件不依赖该包。
新建页在 Host 接受消息、草稿清空之前调用一次，会话未能打开时撤销。
对方抛错只记一条控制台警告，不影响建立和打开会话。

- [client-motion.test.mts](../test/client-motion.test.mts) 覆盖服务缺失、正常、版本不符、
  返回值异常、抛错、创建失败、会话无法打开，以及运行中启停。
- 工作区根目录运行 `node plugins/dsh-acp-agents/fixtures/check-message-motion.mts`，先构建两个插件。
  [真实 Web 夹具](../fixtures/check-message-motion.mts) 在两个一次性 DSH `0.3.0-rc.4` 配置档里使用本地 ACP 桩，
  逐帧记录输入框、动画框和消息。
  已安装的配置档依次检查首页短句、ACP 对话内自有底部输入框的后续消息（实测确认不触发转场动画，
  消息直接可见且草稿清空）、换行长文、减少动态效果、停用和重新启用；另一个配置档不安装转场插件。
  每次发送都核对会话已打开、消息可见、草稿已清空，控制台无错误。
- 没有使用厂商 ACP 账号，也没有在桌面版中观察。

## 2026-12-21 新建页与会话输入框共用听写和术语校对

两处受控文本框共用 `src/client/composer-draft.ts`（已于原生 UI 融合改造中退场）。
共享听写包负责音频、转写、润色计划和版本切换，ACP 提供当前工作区、会话、草稿和选区，提交时清除本次润色。
转写遇到冲突时先让用户选择插入或放弃，避免发送后丢失待插入文字。
可选的 `dsh-draft-glossary.review` 工厂在工具栏展示本地校对建议；录音时隐藏入口，保留本次忽略项。

- `npm test` 通过 266 项测试。新增客户端用例覆盖无语音服务时的校对、组字和切换会话后拒绝旧建议、
  冲突时改选区手动插入、段外编辑后撤销、发送与切换会话时丢弃迟到结果。
- 工作区根目录运行 `node plugins/dsh-acp-agents/fixtures/check-composer.mts`。
  先构建本仓、草稿术语校对和口述润色。
  [真实 Web 夹具](../fixtures/check-composer.mts) 在一次性 DSH `0.3.0-rc.4` 配置档里使用本地 ACP 桩、
  合成音频、检查 WAV 的固定转写服务和本地模拟模型。
  浅色桌面和深色 390 像素窄屏均通过新建页及已有会话的四组交互。
  验证忽略首个 `github`、取消录音后其余两项仍可批量采用、回车结束录音、手动润色及原位对照。
  对照层与输入框重合，点击改动可换回和重新采用，整段可换回再换过去，对勾和 Esc 都会还原输入框。
  选中键入的文字出现润色按钮，取消选中恢复上一段的对照，点击后只替换选中部分。
  从新建页发送首条消息进入本地 ACP 对话，控制台无异常。
- 另在独立的一次性 Web 场景记录新建页模型请求数。
  手动模式转写完成时为零，触发后为一；自动模式为一。
  两种模式撤销和重做均未追加请求。
  没有使用真实麦克风、外部识别服务、付费模型或厂商 ACP 账号。

## 2026-12-20 移动端/Web 抽屉隐藏收起态新建 ACP 按钮

- [session-styles.ts](../src/client/session-styles.ts) 新增
  `html:not([data-platform]) [data-dsh-acp-collapsed-new-mount]` `display: none` 规则，
  与原生 `HeaderLeadingControls` 的 Desktop-only 条件对齐；Web 56px 窄栏（rail）与 Windows 标题栏使用其他挂载标记，
  不受影响。
- 验证：`test/hero-style-parity.test.mts`（已随原生 UI 融合改造退场）曾固定该规则；
  `npm test` 252/252 通过，`npm run check` 通过（单测、类型、构建产物一致性与 DSH 类型钉住）。
  另在一次性 DSH `0.3.0-rc.4` Web profile 的无头 Chrome 中确认：390×844 触屏抽屉内挂载为 `display: none`、
  侧栏展开按钮正常显示且 `--dsh-frame-leading-clearance` 保持原生 `48px`；1366×860 桌面 Web 收起窄栏仍显示该按钮。

## 2026-12-20 ACP 新会话页原生 Hero 样式对齐与双层回归防线

- **对齐改动**：
  - 在 `src/client/hero-page.tsx`（已退场）、[session-composer.tsx](../src/client/session-composer.tsx)
    与 [session-styles.ts](../src/client/session-styles.ts) 对齐 DSH `0.3.0-rc.4` 原生空白页：
    补齐 40 px 透明 `data-window-drag` 顶栏（窄屏抽屉通过负 `margin-top` 跨平台抵消 `AppFrame` 顶距）、
    扁平化 Hero 栈与标题间距、`padding-bottom: 32px` 上浮重心、
    基于 CSS `64cqw`/`100cqw` 容器查询的 `dsh.conversation.contentWidth` 列宽轴实时同步（无需 `ResizeObserver`）、
    工作区与 ACP 配置档紧邻左排，
    并将「加载 ACP 客户端」移入输入栏左下工具区（加载后切为真实模式/模型选择器并在右上角显示刷新卸载图标）。
- **双层回归测试**：
  1. **静态上游契约测试**（`test/hero-style-parity.test.mts`，
     已随原生 UI 融合改造退场，原随 `npm test` / `npm run check` 自动运行）：
     直接核对已钉住的 `@deepseek-ai/dsh-client-ui-conversation`（`ConversationRoot.module.css`、
     `HeroShell.module.css`、`InputBar.module.css`、
     `ConversationWidthControls.tsx`）与 `@deepseek-ai/dsh-client-ui-layout`（`AppFrame.module.css`）中的关键几何、
     字体、主题 token 与宽度公式，并校验 `SESSION_STYLES` 派生规则无漂移及模拟漂移可被拒绝；
     合法/非法宽度输入由 [client-session.test.mts](../test/client-session.test.mts) 覆盖。
  2. **实机无头 Chrome A/B 几何对照夹具**（`fixtures/check-hero-parity.mts`，
     已随原生 UI 融合改造退场）：一次性 DSH `0.3.0-rc.4` Web + 无头 Chrome 在深浅双主题、
     桌面 1366×860（未预加载 / 已预加载 / 自定义列宽 `dsh.conversation.contentWidth = 760` → 792 px 卡片）与
     窄屏 390×844 下逐项比对原生「新会话」与「新 ACP 会话」的计算盒模型与样式（顶栏高度、标题 Y/字号/行高、
     工作区与智能体芯片位置/间距、输入卡 X/Y/宽/高/圆角/背景/阴影、发送按钮尺寸/背景及窄屏标签收起），
     全部在 `<= 1–2 px` 误差内通过且零控制台错误。

## 2026-12-20 侧栏连续性补齐（运行态、待批准、草稿）

- **问题**：路线二迁入原生 `Session` 后，宿主列表刷新或冷打开可能覆盖 ACP `running` 状态；
  待批准权限未写入 `uiSession.registerPendingInteraction`，
  且 `conversation.composer` 注册优先级为 `10`（`SlotCore` 按升序选举，会输给 `0`/`1` 的审批输入栏）；
  草稿仅保存在 `AcpSessionStore` 内存字典中，`dsh-session-draft` 看不到、刷新会丢失，「由 DSH 接管」后不保留。
- **修正**：
  - 移除 `AcpSessionStore.create()` 中多余的 `refreshNativeSessions()` 调用，
    并在 [native-takeover.tsx](../src/client/native-takeover.tsx) 订阅 `store` 与 `sessions.list`，
    通过 `sessions.handleSessionStatus` 持续对齐未交接 ACP 会话的 `running` / `starting` 状态，在结束、
    交接或卸载时仅撤回本插件声明过的断言。
  - 在 `package.json` 的 `dsh.client.inject` 显式声明 `@deepseek-ai/dsh-client-ui-session`，
    将 `conversation.composer` 与 `conversation.chat.user.before` 的链优先级从 `10` 改为 `-10`，
    并向 `uiSession.registerPendingInteraction` 发布 `{ key, kind: 'approval', sessionId }`（不含 `answerable` 与
    `PendingApproval` 原型，避免与中控台重复列出或误入原生审批面板）。
  - 在 [session-store.ts](../src/client/session-store.ts)、
    [index.tsx](../src/client/index.tsx) 与 [native-takeover.tsx](../src/client/native-takeover.tsx)
    将 ACP 草稿与原生 `SessionInput`（`useInput` / `conversation.input.for`）双向同步；
    未保留绑定且清空草稿时回退清除 `dsh.conversation.<id>`。
- **验证**：详见下文运行日志与[客户端会话测试](../test/client-session.test.mts)；
  自动置顶断层由 `dsh-auto-pin-session` 同步补齐（覆盖无宿主 `Agent` 的新建原生 `Session`）。

## 2026-12-20 并发与嵌套工具批次屏障修复

- 问题：当外部 ACP agent 并发或嵌套调用工具（如父 `Task` 未结束时子工具提前完成并继续发起新工具），
  或工具运行中插入 `steer` / 取消回合时，
  [原生会话桥](../src/lib/native-session-bridge.ts)会在同一 step 内交错写入 `assistant/message` 与 `tool/result`。
  交回 DSH 后启动 DeepSeek Messages 模型会报错 `INVALID_REQUEST: DeepSeek Messages tool calls need immediate results`。
- 修正：在 `NativeSessionBridge` 中按 `openToolIds` 增加工具批次屏障，
  暂存先完成的 `tool/result` 与中途 `steer` 的 `user/message`，并屏蔽迟到的非终态状态回退；
  待同批工具全部结清或 `settleTurn` 收尾时，先提交缓冲的 `assistant/message`，再连续写出全部 `tool/result`，
  最后在新 step 推进后续 `steer` 或回复。
- 验证：
  - 工作树 `npm test` 与 `npm run check`（`DSH_INSTALL_DIR` 指向已安装的 DSH `0.3.0-rc.4`）通过，
    `241/241` 项测试、`tsc` 类型检查、构建产物校验与类型钉住检查（`DSH 0.3.0-rc.4 / cordis 4.2.1`）全部通过。
  - `node tools/check-md-links.mts plugins/.acp-batch-barrier` 通过（11 个 Markdown 文件，0 个断链）；
    `node tools/new-dsh-plugin/cli.mts --check` 仅因临时工作树目录名与包名不同报错，其余检查均无问题。
  - 直接用已安装的 `@deepseek-ai/dsh-session-format-v3-to-v4` `assertReleasedV4Relationships`（35 个
    事件）与 `@deepseek-ai/dsh-llm-deepseek` `DeepSeekAdapter`（`DeepSeek-V4.1-Flash`，
    mock `fetch`）验证：重叠子代理工具、中途 `steer` 与中途取消两轮历史序列化为 7 条 wire messages 并通过校验，
    而修复前的交错历史样本仍被 `DeepSeekAdapter` 以 `DeepSeek Messages tool calls need immediate results` 拒绝。

## 2026-12-20 原生接管界面修正

环境：DSH `0.3.0-rc.4` Web、一次性 `DSH_HOME`、无头 Chrome 1366×860，深浅主题各一轮。
本地假 stdio ACP agent 广告 `mode`、`model`、`thought_level` 三项配置，回合保持运行直到收到 `session/cancel`。

- ACP Hero 页的标题栈从贴顶（`y = 0`）移到 `y = 330`，与同一窗口内原生 Hero 的位置一致。
- 顶栏 `ACP · <配置档>` 徽标宽度从 28 px 恢复为 140 px，完整容纳状态点、文字和展开箭头。
  原因是已退场标签栏的 `.acp-header-menu-btn { width: 28px }` 规则仍然生效。
- 回合运行中禁用的模型按钮里，模型名与推理档位的计算颜色一致（深色主题均为 `rgb(67, 69, 74)`），
  推理档位不再比模型名更亮。
- 实页中，回合结束后顶栏菜单显示中控台进程行的「空闲保活」，输入区底栏显示「进程运行中」。
  菜单改用底栏的会话运行文案后，[客户端测试](../test/client-session.test.mts)确认两处一致，撤掉修正时该测试失败。
  这一项没有再回到实页复核。
- `npm test` 与 `npm run check` 通过 237 项测试；类型钉住检查在 `DSH_INSTALL_DIR` 指向已安装的 DSH 时通过。

同一环境下，原生会话运行中的侧栏行显示「进行中」，ACP 会话行没有显示。
宿主列表和状态采样只按原生 Agent 的状态给出 `running`，插件发出的 `api-session/status` 会被随后的列表刷新覆盖。
（注：已于同日「侧栏连续性补齐」一节在客户端经 `sessions.handleSessionStatus` 持续对齐解决。）

## 2026-12-20 路线二：原生会话实时写入与零拷贝原位接管

环境：DSH `0.3.0-rc.4`、Electron `44.11.5`、Node.js `24.15.0`、一次性工作区与无头 Chrome。
本轮彻底退场路线一（`acp_session` v1 转录副本、`/transfer`、`native-handoff.ts`、
`session-handoff.ts`、专用聊天面板与 `dsh-session-list` 侧栏混排），
改由[原生会话桥](../src/lib/native-session-bridge.ts)实时写入 DSH 原生 v4 `Session`（`session-<uuid>`），
并通过[原生接管槽位](../src/client/native-takeover.tsx)接管输入区。

- `npm test` / `npm run check`：236 项单元测试全部通过（包含新增的[桥接测试](../test/native-session-bridge.test.mts)
  及[客户端测试](../test/client-session.test.mts)），构建产物检查与 TypeScript 类型检查均通过。
- `node archive/tasks/2026/2026-12-20-acp-native-session-and-distill/verify-phase2-live.mts`（历史验证脚本，
  已随任务归档）：真实加载构建后的本插件与本地假 stdio ACP agent，
  验证 Hero 新建直达原生 `main.conversation`、实时流式与工具卡片、右栏文件预览、中控台活跃进程行、
  点击「由 DSH 接管」零拷贝交回原生输入区且下一轮 LLM 请求包含完整 ACP 历史。

---

## 历史记录（路线一，已于 2026-12-20 退场）

以下为历史版本的验证记录存档，涉及的旧文件与旧夹具已随路线二落地移除。

### 2026-12-20 交接协议清理

沿用下节环境与复现命令。`npm test` 和 `npm run check` 各通过 371 项，无跳过。
宿主只注册 `POST /transfer` 处理交接。
回归覆盖旧路由未注册、缺少模式或语言、预览与语言不符、工作区仅路径相同、回合缺少结束标记及错误回执。
被拒绝的请求不会创建或关联原生会话。
接管遇到无效目标编号或关联失败时，客户端重新获取归属并保留未发内容。

原生重启和写入中断恢复共 10 个进程通过。中控台两种注册顺序均通过。
独立和四插件组合的双端 Web 回归在深浅主题、1366、390 和 320 像素宽度下通过。
三轮 ACP 对话接管后只显示一行，旧窗口误发被拒，首次原生模型调用来自用户主动提交的下一轮。

## 2026-12-20 实时投影、进程列表和原位接管

验证环境为 DSH `0.3.0-rc.4`、Electron `44.11.5`、Node.js `24.15.0` 和一次性工作区。
以下检查使用合成记录、可控的本地 ACP 子进程和确定性模型，没有使用日常 profile、厂商账号或外部模型。
旧版交接和中控台记录留作历史对照。
当前入口与操作见[中文指南](../README.zh.md#交互式-acp-会话原生新会话-hero-与输入栏)。

### 复现

先按[源码安装说明](../README.zh.md#安装)构建依赖。
在本插件目录运行以下命令。原生重启夹具需要桌面应用。
两项 Web 检查需要工作区测试工具、桌面应用和独立 Chrome。
中控台夹具需要相邻插件的编译产物。
组合检查还需要常驻与归档插件使用同一版共享列表重新构建。

```sh
npm test
npm run check
node fixtures/native-restart.mjs
node fixtures/check-activity-hub.mts
node fixtures/check-live-projection.mts
node fixtures/check-live-projection.mts --combined
npm pack --dry-run --json
```

`npm test` 与 `npm run check` 均通过 369 项，零失败、零跳过。
类型和构建产物一致，依赖类型匹配 DSH `0.3.0-rc.4` 与 Cordis `4.2.1`。
打包预检含 52 个文件，包括八语、编译好的会话逻辑和三份依赖许可，不含测试夹具。
工作区根目录执行 `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents` 通过。
共享列表的 53 项单元测试、6 项跨插件测试和四个使用方共 122 项测试通过。

### 归属与写入

安装版恢复普通会话时，原生发送可以使用默认模型。原生 Chat 的事件源依赖当前绑定。
提前创建带说明的会话无法在插件停用后独立保证只交给 ACP。
因此首条消息建立插件记录，原入口在工作区侧栏指向 ACP 面板。
直到用户确认，原生会话日志和工作区成员均无新增。
标题、厂商编号和候选编号均不足以认领原生会话。

[宿主](../src/lib/session-manager.ts)和写入器（已退场的 `src/lib/native-handoff.ts`）在写入前保存接管操作与原件，
固定来源修订、工作区、档位、语言、转换版本和选取摘要。
重试按同一次操作核验目标头、完整导入段与 `session/end-seed`，先记下已核验，再补关联和完成记录。
部分写入、同名异源或无法判断时拒绝覆盖，不追加第二份。
原生列表可能先收到 DSH 会话。只有确认归属后才合并两行，避免误占其他会话。
历史已写而关联尚未完成时，插件能冻结 ACP 入口，无法禁止宿主独立打开已存在的原生会话。

[重启夹具](../fixtures/native-restart.mjs)分跨工作区复制、同工作区接管和写入中断三组，共十个独立进程。
在创建事件已经落盘、尚未关联时强制以 86 退出。
重新加载后只有一个目标，拒绝撤销，重试只补关联，重复确认返回同一编号。
每组在不加载 ACP 会话管理器的进程中继续第四轮，模型收到的角色、消息与选定历史逐项一致。
第五轮目标策略独立拒绝新工具，实际执行为零。再次冷读得到五个已结束回合。
导入、恢复与回读时模型调用均为零。

宿主回归（已退场的 `test/takeover.test.mts`）与转换回归（已退场的 `test/native-handoff.test.mts`）覆盖八语三档、
跨轮同名工具、插话、后台唤醒、工作区变化、与接管并发的唤醒、直接子进程及后代退出核验失败、
丢失回执、部分前缀和已核验目标被移除。
分支先截到当前上下文的已结束回合，再执行预算选取，之后的内容和标题均不能进入分支。
长回合按约一秒的间隔保存变化。异常退出后以最后成功保存的记录为准，最后一次写入以后的内容可能丢失。
没有模拟机器断电，也不能证明在宿主外删除了日志和工作区索引且从未留下核验凭据的目标曾经存在。

### 双客户端与多插件

真实 Web 夹具（已退场的 `fixtures/check-live-projection.mts`）使用 `local` 配置档、
本地 ACP 子进程（已退场的 `fixtures/projection-agent.mts`）与 `mock/fixture` 模型。
两个独立浏览器客户端覆盖深浅主题与 1366、390、320 像素宽度。
打开休眠历史没有唤醒进程。工具运行中切换详细、骨架再回到详细，摘录不丢失，运行中不能确认接管。
到达失败结果后需重新核对，重新打开的按轮预览与更新结果一致。
连续 Enter、双击和左右方向键不会越过核对。接管成功后两端各显示一条原生会话，顶栏能返回原件。
原生历史三轮、工具成对。显式发出第四轮前模型请求为零，随后为一次。

截留第二端旧请求，待第一端接管后放行，收到 HTTP 409 `takeover-conflict`。
深色组还在首条追问已经出队、第二条仍在等待时接管。
刷新前后，该端草稿、被拒的首条追问、未发的第二条追问各出现一次且顺序不变。
另一端只保留本端草稿。
这些文字只在当前标签的 `sessionStorage` 临时保存，没有进入 `localStorage`、原生输入、历史或模型请求。
[客户端回归](../test/client-ownership.test.mts)另测增量缺口、重连时回到较早检查点、
过期响应、另一端主动停止和错过撤销的窗口。
未发内容回归（已退场的 `test/session-unsent.test.mts`）覆盖迟到的拒绝响应、撤销后恢复编辑与临时存储不可用。

组合夹具（已退场的 `fixtures/projection-combined.mts`）分别按 ACP、中控台、归档、常驻及逆序加载。
两组都只有一份工作区列表。普通会话可以常驻、归档和只读打开。
中控台同一进程的两项审批可以翻页，按 Esc 不答复。
依次拒绝后原行从两项变成一项，再转为执行、空闲，接管后消失。
同一位置再次右键关闭菜单，移动 30 像素后右键重新定位，再次点击省略号关闭菜单。
重命名自动全选，按 Esc 回到原行。
[中控台夹具](../fixtures/check-activity-hub.mts)用两份编译包、Cordis 与 JSDOM 检查 504 条历史、宽栏与窄轨。
审批变化和停止期间计数仍为 3，进程退出后降至 2，清理后归零。
两种加载顺序均检查断线重连、单一事件流和卸载清理。
Web 尺寸及点击检查基于 DOM 与真实键鼠事件。
未覆盖系统读屏、实体触屏或真实厂商模型的上下文表现。

## 2026-12-19 第三阶段改为原生多轮交接

在 DSH `0.3.0-rc.4` 上使用隔离环境和三轮合成记录。
下文早期单轮实现的验证结果仅供追溯。

### 转换与重启

客户端提交选中的轮次、摘录说明、档位、来源修订与目标工作区。
宿主读取来源并按同一档位重算，逐项核对顺序、消息、活动、时间和省略统计后，
只用宿主的选取结果（已退场的 `src/lib/session-handoff.ts`）创建历史。
转换逻辑（已退场的 `src/lib/native-handoff.ts`）按已收录的顺序重新编号，保留原序号和已知时间。
来源中的用量快照不计入目标模型用量。
每条收录的助手消息或工具组形成一个原生步骤，无法复原厂商的模型调用边界。
工具汇总位于该组首次出现的位置。历史调用使用未注册执行器的 `acp_history`，结果与调用一一配对。
审批、后台唤醒、计划和缺失答复提示带 `acp-handoff` 来源，仅作上下文。
没有原生对应状态的旧轮次和运行中快照按中断收尾，保留已有原因。
工具失败和回合正常结束可以同时成立。

执行 `npm run build` 后运行[三进程夹具](../fixtures/native-restart.mjs) `node fixtures/native-restart.mjs`。
首进程验证访客请求被拒，所有者导入摘要后，三轮分别为完成、取消、完成，三个复用同一 ACP 编号的工具生成三组独立关联。
第二个进程停用 ACP 会话管理器后恢复，新问题从第四轮开始。
本地确定性适配器收到的历史消息与持久记录逐项一致，可从用户插话、计划和工具结果分别找到接口约束、时区待办和文件路径。
第五轮新工具请求由目标策略拒绝，执行次数为零。第三个进程回读五个已结束回合，原 ACP 条目未变。
未连接外部模型。

### 真实页面

一次性 DSH Web 和 Chrome，中文界面，浅色和深色各检查 1366、390、320 像素宽度。
六组均从 ACP 菜单进入，核对三档，按 Esc 后焦点返回更多操作。
选择目标后用详细档创建，回执列出收录量与需关注项。
无需手动刷新，直接打开三轮六步的原生历史。插话在首轮两段助手文字之间。
展开活动可查到文件线索、唤醒、历史审批、待办和两次失败。
回执 ID 与目标工作区唯一新增项相同。
逐条核对 JSONL 至首个 `session/end-seed`，导入段无待发送消息、模型请求或授权事件。
其后的目标权限与沙箱设置不包含 ACP 的 `allow_always`。
原始命令、工具输出和差异正文均未进入历史。

桌面另验骨架与摘要。三档均保留三轮，骨架仅保留两次异常工具，摘要和详细均可查到文件路径。
三档从原生页切回 ACP 均可取回未发送草稿。
桌面核对长对话时调高了浏览器视口并展开过程。

`npm test` 和 `npm run check` 各通过 328 项。
脚手架检查通过。

## 2026-12-19 按轮查看交接预览（旧版单轮导入）

使用下文的三轮样例，在 DSH Web `0.3.0-rc.4` 的一次性中文环境中分别检查浅色与深色，
视口为 1366 × 900、390 × 844、320 × 568。
六组均从 ACP 菜单进入，默认展示分轮摘要。
用 Tab 和 Enter 切换到交接原文，切回后聚焦正文，用 End 和 Home 滚动。
骨架、摘要、详细各显示三轮，交接原文与此前的 308、353、370 字样例逐字一致。
核对历史审批、插话、失败与待办，检查差异正文、工具输入输出及厂商标识没有进入预览。
六组都在目标工作区新增一个与回执 ID 相符的原生会话，未见横向溢出或控制台错误。
本轮页面检查止于创建回执，下文的打开和关闭焦点问题仍未处理。
复制通过客户端测试替身验证。

与 `ad3c723` 的提取器比较八种语言、三档、五种轮数和长短两组内容，共 240 组文字、字符数和上限一致。
缺少结束原因和时间的旧记录仍可预览。
`npm test` 和 `npm run check` 各通过 323 项，三进程重启续聊、脚手架和打包干跑均通过。

## 2026-12-19 交接页面实测（旧版单轮导入）

DSH Web `0.3.0-rc.4`、插件提交 `3ac0ed1`、无头 Chrome 159、中文界面。
每组使用独立的临时 `DSH_HOME`、浏览器配置和两个工作区。
用原生存储写入三轮合成 ACP 历史，包含插话、差异路径、后台取消、历史审批、失败工具和时区待办。
仅配置本地模拟模型和不执行任务的 ACP 样例。通过 CDP 在实际页面操作，窄屏使用移动视口模拟。
未测试 Electron 窗口、实体手机或真实厂商。

| 视口 | 主题 | 最终确认档位 | 确认后目标新增 | 回执直接打开 | 刷新后侧栏回读 |
| --- | --- | --- | --- | --- | --- |
| 1366 × 900 | 浅、深 | 摘要 | 各 1 个 | 均失败 | 两组正文一致 |
| 390 × 844 | 浅、深 | 骨架 | 各 1 个 | 均失败 | 两组正文一致 |
| 320 × 568 | 浅、深 | 详细 | 各 1 个 | 均失败 | 两组正文一致 |

**打开失败可复现。** 在 ACP 已有对话中经「更多操作 → 交接预览 → 新建 DSH 会话…」
选择另一工作区，确认后核对回执，再点「打开 DSH 会话」或用 Enter 激活。
六组均提示「未能打开已保存的会话，请重试打开」。重试没有重复创建。控制台与未捕获异常列表为空，
调试器在重试时捕获到 `SessionManager.resolveTarget` 抛出的 `sessions.retain: unknown session <回执 ID>`。
目标工作区已有该 ID，当前页面侧栏缺少对应行。
[打开逻辑](../src/client/index.tsx#L346-L352)直接调用 `uiWorkspace.openSession`，
回执按钮（已退场的 `src/client/session-page.tsx#L836-L841`）捕获同步异常并显示提示。

刷新后可从目标工作区按回执 ID 打开，来源和档位可见，原生代码块正文与确认文字逐字一致，ACP 原摘要不变。
**刷新会丢失未发送草稿。** 另用浅色桌面保留原页，在同一浏览器新标签页打开同一 DSH Web 站点，
从目标工作区打开该 ID，核对正文后切回原页，草稿仍在。
对照组仅切到空白标签页再返回，原页重试仍失败。

每组均切换三档，核对插话、时区待办与失败记录，确认原始命令、输出、差异正文和草稿未带入。
未选目标时确认按钮禁用。搜索并选中工作区后显示完整路径，切档仍保留选择。
取消未新增会话，草稿保留。两种主题均可读，弹窗、路径与按钮无横向溢出。
320 像素宽时底部按钮分两行，正文区域需纵向滚动。
Tab 和 Shift+Tab 在预览内循环，方向键、Home、End 可换档。
Esc 先关闭选择器并返回选择按钮。再次 Esc 关闭弹窗后焦点落在 `body`，没有回到「更多操作」。
创建成功后焦点落在状态文字。

临时源码副本中 `npm test` 和 `npm run check` 各通过 322 项，脚手架检查通过。
现有客户端替身测试未覆盖真实页面对新会话 ID 的识别。

## 2026-12-19 交接到独立原生会话（旧版单轮导入）

在插件目录执行 `npm run build` 后，
用提供 `DSH_INSTALL_DIR` 与 `DSH_NODE_EXECUTABLE` 的桌面版环境运行 `node fixtures/native-restart.mjs`。
[三进程测试](../fixtures/native-restart.mjs)只加载安装版 DSH `0.3.0-rc.4` 的运行包，
用一次性 `DSH_HOME`、两个不同的工作目录、JSON 存储域和 JSONL 会话后端。
每个子进程限时 20 秒，结束后清理临时目录。
没有加载用户配置或连接模型厂商。

1. 写入合成 ACP 记录，含「保持接口不变」插话、已选 `allow_always`、失败的执行、文件位置和时区待办。
   通过原生 Connection 的进程内 Fetch 分发，非所有者请求返回 403，所有者确认后只在目标工作区新增一个会话。
   创建逻辑（已退场的 `src/lib/native-handoff.ts`）调用 `agents.create` 写入一轮已结束的历史，
   保留空系统消息位置，以来源记录和标明 `acp-handoff` 的文本块承载预览。
   没有父会话、待发送消息、模型选择或工具事件。
2. 新进程从目标工作区取回同一 ID，经 `sessionQuery.observeSession` 核对工作目录和 `ACP · Fix export` 标题。
   关闭 ACP 会话管理器后，通过 `agents.resume` 恢复。
   空闲时模型请求和工具调用均为零。发送新问题后，原生 Agent 循环调用本地确定性适配器，
   从收到的历史提取 `Keep API`、`Check timezone case` 和 `parser.ts`。
   再显式请求同名测试工具，目标 `tools.guard` 拒绝一次，执行函数未运行。
   模型共收到三次请求，含拒绝后的下一步。
3. 第三个进程回读到三个已结束回合，包括导入、问答和新工具探针。
   唯一的原生工具调用属于新探针，结果为错误。
   每次重启都能回读 ACP 原条目，厂商会话标识、命令参数和输出未进入新历史。

宿主回归（已退场的 `test/native-handoff.test.mts`）覆盖八语三档逐字校验、无确认、
伪造内容、来源变化、目标失效、服务缺失和创建失败。
会话已保存但关联失败时返回原 ID，避免重试打开时重复创建。
这些检查验证历史确实进入下一次模型请求和权限判断路径。
真实模型对历史的理解仍取决于模型及用户的新指令。

[客户端回归](../test/client-session.test.mts)覆盖选择目标、切换档位、显式确认、重复点击、切换会话、回执丢失和打开失败。
独立评审发现预览过期可能盖住创建结果不明的提示，现优先提醒核对原生列表。
回执只保留在当前页面内存中。跨页面刷新没有自动去重。
`uiWorkspace.openSession` 同步分发跳转，插件只能捕获服务缺失和同步错误。
没有在真实桌面窗口验证点击跳转、深浅主题、窄屏、键盘焦点或控制台。

`npm test` 和 `npm run check` 各通过 322 项，工作区脚手架检查通过。
全量测试首次发现模块从 `data:` 地址重载时报 `ERR_INVALID_ARG_VALUE`，原因是启动时尝试解析文件路径。
改为确认交接时按需读取语言资源后，重载测试通过。

## 2026-12-19 交接预览与分级摘录

按[多轮交接设计](../DESIGN.md)，正式提取函数（已退场的 `src/lib/session-handoff.ts`）直接处理当前会话快照。
只处理最后一次全新开始后的记录。沿用第一阶段三轮存储回读夹具，三档都保留「保持接口不变」、
后台取消、时区待办和最后一次失败，排除 30,000 字符的日志和唤醒提示原文。
摘要按轮统计相同动作、状态和退出码的调用，标明读取位置与差异路径。
详细档按原顺序展开插话和过程消息。

- 内容测试（已退场的 `test/client-handoff.test.mts`）覆盖连续助手消息、末尾计划更新、已完成计划覆盖待办、
  非零退出码与工具完成状态同时出现、历史字段缺失、静默、流式和截断消息。
  101 轮合成记录在八种语言和三档上限内都保留首问、早期插话、最近用户要求、最后答复、计划与后台失败。
  仅摘要和详细档带文件线索。预算按 Unicode 码点计算，含标题、换行和省略统计。
  另一组样例检查长文本两端、表情字符、换行和短会话的剩余预算。
- [构建后的客户端测试](../test/client-session.test.mts)通过顶栏菜单打开预览。
  更换档位、后台更新、复制失败与重试、关闭、空记录和跨会话切换均未发送 Host 操作，
  草稿保留，剪贴板替身收到的文本与预览一致。
  独立交互复核后补测弹窗前台时审批和听写让出快捷键。
- `npm test` 和 `npm run check` 各通过 315 项，工作区脚手架检查通过。
  React 测试仍有弃用与 `act(...)` 环境警告。
  沿用插件既有的宿主 UI 模块，参考 DSH `0.3.0-rc.4` 的 `Modal` 和 `SegmentedControl`。
  测试以替身提供控件、模态状态、语言服务、剪贴板和网络。
  未读取私人历史、调用真实厂商或重新安装插件。
  未在实际窗口检查深浅主题、窄屏、焦点、系统剪贴板及控制台，未测试原生导入。

## 2026-12-19 交互式会话的交接信息

按[多轮交接设计](../DESIGN.md)，用进程内假 Agent 驱动构建后的会话管理器，经 `DomainFacility` 和内存 KV 保存，
再由另一管理器打开，读取 `acpSessions.getConversation(id)`。
第一阶段曾用 `handoffSample` 比较同一份记录的简略和详细读法，第二阶段改由正式提取函数覆盖这些断言。
没有请求模型、读取真实会话、写入原生 Session 或安装新版本。

- 三轮夹具含插话、`session/load` 后的后台唤醒、取消和缺少最终答复的追问。
  两种读法都能找到最新约束和时区待办。
  复用工具编号的四次调用各自保留，计划每轮至多保留一份，按最后更新位置排列。
  详细读法区分读取位置、编辑差异、失败状态和预览截断。
  两种读法均排除工具输出和唤醒提示原文。
  全新开始后只取 `restarted_new` 之后的记录，原历史仍可读。
- 普通用户或唤醒条目的 `stopReason` 保留已知结束原因。
  `quiet` 表示静默计时结束，原因缺失时保留未知。`end_turn` 单独不能证明有答复。
  测试覆盖请求错误、审批中断后重开两次、拒绝回执、取消、输出上限、截断与刚好达到长度限制。
  `truncated` 标记助手或思考文本被裁切，或一次工具调用的任一更新触及本地裁切限制。
  工具标记不说明具体哪一段缺失。原有落盘时机不变，异常退出后只能恢复最近一次保存的内容。
- `test/companion.test.mts` 区分自主回合的显式结束与静默收敛。
  `test/client-turns.test.mts` 核对历史取消、中断状态，以及计划最后更新时仍有可见的尾部答复和复制文本。
  未在真实窗口核验点击、折叠、剪贴板和主题。

Node.js 24.15.0 下 `npm test`、`npm run check` 各通过 310 项。
类型匹配 DSH `0.3.0-rc.4` 和 Cordis `4.2.1`，构建产物与工作区脚手架检查通过。
测试输出含 `react-test-renderer` 弃用和 `act(...)` 环境警告。

## 2026-12-19 Web 斜杠菜单与单次委派

按[单次委派设计](../DESIGN.md)，用构建后的 Web 插件、DSH `0.3.0-rc.4` 原生命令与输入控制器、
插件实际的 Fetch 处理器串联验证。
模块加载器、编辑器、图标组件、语言服务、网络、会话和子代理使用测试替身。
对照旧版截图和同版本 `MenuView` 的渲染条件核对候选字段。
未安装或发布插件，未启动真实 ACP 进程，未在实际窗口核验深浅主题、窄屏省略、焦点与输入法。

- 三个默认目标在八种语言下各有一行，包含智能体图标、本地化动作、稳定命令名、说明及参数提示。
  菜单打开时切换语言可更新标题，覆盖 `pt-BR`。
  中文输入 `/委派` 找到三项，`/codex` 和 `/acp-codex` 定位到同一项。
  说明中的词不参与搜索。原生首项保留默认高亮，正文中不出现委派候选。
- 点击、回车、Tab、空格和草稿恢复只进入参数状态，Esc 保留输入。
  完整直输走同一提交逻辑。附件被拦截，空任务、错误选项、超深度、过期会话和禁用的命令标记均无法启动任务。
  多行任务只启动一次，并产生启动通知和活动记录。丢失响应时提示先查看活动记录，不自动重试。
  自定义中文名称可以搜索，启动失败不在提示中回显任务和内部诊断。
  卸载后已选的命令标记仍给出可读的错误提示，且不能提交到另一会话。
- `sessions: false` 时单次委派仍可使用。目录仅返回标识、名称和启用状态。
  真实 Cordis 测试覆盖 Web 依赖迟到、移除、恢复及插件停用。
  Web 入口工作时不重复注册同名宿主命令，反馈由输入区呈现，宿主不生成该路径的 `command/run` 和 `command/done`。

`npm test` 和 `npm run check` 各通过 306 项。
脚手架检查通过，类型与 DSH `0.3.0-rc.4`、Cordis `4.2.1` 匹配。
`npm pack --dry-run --json` 确认发布包包含客户端、宿主入口、命令路由和八份词典，未带入测试和夹具。

## 2026-12-19 单次委派命令与八语回执（宿主目录路径）

按[单次委派设计](../DESIGN.md)，每个 profile 保留一条带参数的宿主命令。
`test/command.test.mts` 通过 `fixtures/command-test.mts` 加载 DSH `0.3.0-rc.4` 的原生菜单和输入控制器。
三个默认 profile 在八种显式语言下各有一行，核对了说明、提示、空任务、选项拒绝和成功回执，
另对照八份原始词典的键与占位符。
`/claude` 能找到对应命令，`/委派` 无法按说明搜索。
自动语言和未知语言回退为英文，`pt-BR` 使用葡萄牙语。
切换偏好时，进行中的启动请求仍使用原语言。

提交流程接入真实 `CommandRuntime`，覆盖键盘、点击、空格、Esc、组字期间的回车、命令标记恢复和附件预检。
附件被拦截后草稿不变。无附件的命令被受理后，还要检查 `command/done` 才能判断业务是否成功。
选项拒绝没有启动委派，多行任务只启动一次。`command/run` 不重复记录参数。
选项、深度或启动错误的多行回执提供可复制的命令。
用模拟 ACP 进程验证了启动超时和清理失败提示。

`npm test` 和 `npm run check` 各通过 299 项。脚手架检查通过。
`npm pack --dry-run --json` 确认发布包包含八份词典和宿主命令模块，没有带入测试工具。
编辑器、语言设置、会话日志存储和外部代理使用测试替身。
未改动用户配置，未调用真实模型。未在实际窗口核验焦点、输入法、回执展开、深浅主题和窄屏布局。

## 2026-12-19 语音输入期间的会话底栏

按[产品设计](../DESIGN.md)，语音控件只替换卡片内的工具行。
展开前测量工具行高度，展开期间将其用作最小高度，退出后恢复自适应布局。
客户端测试在原构建上复现了录音时底栏消失的问题。
修复后，请求麦克风、录音、转写和等待确认期间保留同一个底栏。
模拟会话更新时，进程状态随数据切换，用量环从 10% 变为暂缺，再显示 25%。
录音时按一次 `Esc` 关闭用量详情，再按一次取消录音。
`npm test` 和 `npm run check` 各通过 294 项，脚手架检查与 `npm pack --dry-run --json` 通过。
测试使用模拟音频、键盘事件和换行后的工具行高度。
已确认运行中的 ACP 面板注册，未在实际窗口测量位移或核验深浅主题，未使用真实麦克风。

## 2026-12-19 听写与口述整理

按[产品设计](../DESIGN.md)，新建页与已有会话共用 `useVoiceInput`，各自持有 `@miorin/dsh-voice-dictation` 的听写控制器。
`npm test` 与 `npm run check` 各通过 293 项。脚手架检查通过，八种语言的词条齐全。
客户端测试用模拟录音和网络响应验证了自动插入、冲突后手动插入、光标位置、警告角标与独立警告、撤销和重做。
独立警告的点按提示和无障碍标签都列出变化前后的片段。
发送失败保留待插入的转写和可重试的录音。润色失败可重试，无需重新录音或转写。
编辑、隐藏页面、发送失败或切换到新建页后，迟到的润色结果没有覆盖草稿。
未修改 profile，未接入真实麦克风或模型，未在实际窗口核验深浅主题和窄屏排版。

## 2026-12-19 中控台统一计数

按[产品设计](../DESIGN.md)将 ACP 会话作为普通条目交给中控台计数。
`npm test` 与 `npm run check` 各通过 280 项。
`node fixtures/check-activity-hub.mts` 在隔离环境验证两种加载顺序。
运行、待审批和休眠各一条时总数为 3，加入其他来源的一条信息后为 4，移除该来源后回到 3。
宽栏、窄轨徽标和弹层结果一致，标题没有单独的 ACP 数字。
关闭全部会话标签后总数仍为 3。未读取实际窗口或连接外部 agent。

## 2026-12-19 全局 ACP 入口与会话标签

按[产品设计](../DESIGN.md)恢复全局面板入口，移除中控台新建按钮。
`npm test` 与 `npm run check` 各通过 280 项。
新增用例覆盖标签去重与顺序恢复、关闭后选择邻居、草稿与滚动位置保留、临时标签复用、删除失败和首条消息响应迟到。

`node fixtures/check-activity-hub.mts` 在隔离环境中同时渲染主面板和中控台，覆盖两个插件的两种加载顺序。
宽栏和窄轨均只有一份会话目录，左上角入口持续可用。
点击休眠会话与从审批菜单打开来源分别进入对应标签，按方向键切换时焦点跟随。
按加号聚焦准备页，按 `Esc` 返回，关闭全部标签后中控台仍显示完整目录。
没有读取真实窗口或使用外部 agent。
原生布局、实际主题和系统窗口控件间距留待实机目视核对。

## 2026-12-19 ACP 会话列表迁入中控台

依据[产品设计](../DESIGN.md)，删除独立列表及其展开偏好。
ACP 的 `npm test` 和 `npm run check` 各通过 275 项，中控台通过 19 项。
隔离测试覆盖空目录新建、当前会话高亮、会话切换、菜单与确认弹窗、关闭会话功能及注册失败回退。

构建相邻两个插件后，在 ACP 仓库运行 `node fixtures/check-activity-hub.mts`。
脚本通过 Cordis 和 jsdom 加载两份客户端产物，分别验证中控台和 ACP 先加载的情况。
宽栏与窄轨弹层均显示同一份目录。
审批、运行、休眠三个会话对应两个实时事项，历史会话和审批菜单都能跳转，新建可返回准备页。
停用中控台后恢复启动入口，重连后只保留中控台入口，卸载后无残留订阅。

测试使用模拟宿主、会话与界面原语。
未启动外部 agent，未检查真实窗口的主题、布局和原生弹层定位。

## 2026-12-19 中控台与交互式 ACP 审批

依据[产品设计](../DESIGN.md)，在同一客户端存储上接入可选的 `sidebarActivityHub`。
`npm test` 和 `npm run check` 各通过 283 项，类型与 DSH `0.3.0-rc.4`、Cordis `4.2.1` 匹配。
共享组件与中控台各通过 12 项。脚手架检查覆盖八语资源、图标与清单，`npm pack --dry-run --json` 确认包含运行产物。

- 模拟 Host 在选中另一会话时连续收到两条权限请求，验证 SSE 目录只附带请求标识、短标题与时间，
  逐条答复及取消均撤回对应项。
- 隔离 DOM 加载客户端产物，核对两处入口、命令、差异、详情、选项和来源跳转。
  使用模拟按钮事件检查合成点击拦截、重复提交、重试、空选项取消、收起重开、迟到的响应和撤回。
  停用中控台或注册失败时保留原审批卡。
- 本地组合两份客户端产物与 Cordis，分别先加载 ACP 和中控台，检查审批与运行项的排序、颜色、断开重连与订阅清理。

验证使用模拟会话和隔离环境，未启动外部 ACP agent，未在用户窗口进行深浅主题与实际布局验收。

## 2026-12-18 左侧栏底部 ACP 会话快捷列表的默认开合

按[产品设计](../DESIGN.md)将浏览器偏好与当页操作分开保存。
客户端 `apply` 读取 `localStorage` 的 `dsh.acp-agents.default-expanded.v1`，仅字符串 `false` 表示收起。
缺失、非法值或读取异常均沿用原有展开行为。
`AcpSidebarSection` 手动切换时只更新当页状态，侧栏重挂时从 `apply` 的闭包恢复。
`observeSidebarFooterSpace` 报告高度不足时暂时收起列表，保留当页选择。

`plugins.bundle.config` 中的 `DefaultExpandedSetting` 用 `KnobRow` 与原生 `Switch` 显示保存值。
点击标题或开关会写入 `true` 或 `false`，写入失败时保留原值并在行下显示 `saveFailed`。
这一操作不调用 `/api/acp-agents/settings`，重置宿主覆写也不改动本地偏好。

`npm test` 和 `npm run check` 各通过 276 项测试，类型与 DSH `0.3.0-rc.4`、Cordis `4.2.1` 一致。
`test/client-session.test.mts` 和 `test/settings.test.mts` 的客户端夹具覆盖保存、重挂、
重新初始化、读写失败与重试、空间受限时的开合、八语键一致性及宿主设置隔离。
这些检查使用构建产物和测试夹具，未启动真实 ACP 子进程。

## 2026-12-11 按 profile 保活与分离收尾、自主唤醒轮次与伴侣插件接缝

在保持 `@miorin/dsh-acp-agents` 100% 厂商中立与零 `@deepseek-ai/*` 运行时值导入的前提下，
为 `main` 分支补齐面向常驻型/主动唤醒型外部 ACP agent 与同进程伴侣插件的四项通用底座能力（暂不升版，
维持 `package.json` `0.2.0` 并记入 `CHANGELOG.md` `## [Unreleased]`）：

1. **按 profile 的保活与收尾策略**：
   - `src/lib/config.ts` 新增 `profile.idleTimeoutMs`（`0..MAX_TIMER_DELAY_MS`）与 `profile.teardownMode`
     （`'kill' | 'detach'`）。
   - `src/lib/acp-core.ts`、`src/lib/acp-session.ts`、`src/lib/acp.ts` 与 `src/lib/provider.ts` 实现 `'detach'` 模式：
     正常休眠、`disconnect` 与 `dispose` 仅关闭 `stdin` 并在 `disposeEofGraceMs` 内等待桥接子进程自行退出，
     不升级 `child.terminate()` 也不抛 `AcpCleanupError`；
     强制停止 `cancel(id, true)` 与单次委派超时仍升级强杀失控桥接子进程。
   - `src/lib/runtime-settings.ts`、`src/lib/session-protocol.ts`、`src/client/settings.tsx`、
     `src/client/settings-locales.ts`（8 语同步）与 `src/lib/session-manager.ts` 新增按 profile 的 `idleTimeoutMs`
     覆写与 `idleTimeoutMsOf(profile)`，并在运行时设置变更后立即重排各活跃会话定时器。
2. **自主唤醒轮次（`kind: 'wake'`）**：
   - `src/lib/session-protocol.ts` 与 `src/lib/session-schema.ts` 新增 `AcpWakeEntry`（保持 `acp_session`
     `version: 1` 向后兼容）。
   - `src/lib/session-manager.ts` 将 `finishTurn` 与崩溃恢复锚定扩展至 `user | wake`，
     实现伴侣 `triggerWakePrompt` / `beginAutonomousTurn` / `pushAutonomousUpdate` / `finishAutonomousTurn`
     以及空闲长连子进程主动推送自动建轮（`source: 'acp:autonomous'`，含权限审批、两段取消与静默收敛）。
   - `src/client/session-tool-view.ts`、`src/client/session-transcript.tsx`、`src/client/session-styles.ts`、
     `src/client/session-store.ts` 与 8 语 `locale/*.json`（`session.autonomousWake`）实现 `groupConversationTurns`
     识别 `wake` 锚点、`WakeTurnHeader` 紧凑唤醒头（绝不伪装成用户气泡）及唤醒轮次结束后的 `AcpQueueDock` 自动发出。
3. **非标准扩展通知按 profile 内存只读透传**：
   - `src/lib/acp-session.ts` 新增 `onNotification` 并在非回放态把非 `session/update` 通知以及未被标准分
     支消费或携带 `_meta` 的 `session/update` 仅在内存按 `profileId` 派发给观察者，不写入持久 `entries`，
     并隔离观察者同步/异步异常。
4. **轻量 Host / Client 伴侣服务契约**：
   - 新增 `src/lib/companion.ts` 与 `tsconfig.types.json`（在 `package.json` 导出
     `./companion` 含 `types: "./lib/companion.d.ts"`，零外部运行时依赖），
     在 `src/host/index.ts` 经 `scope.provide('acpSessions', ...)` 暴露 Host 侧 `acpSessions` 服务，
     在 `src/client/index.tsx` 经 `scope.provide('acpActiveSession', ...)` 暴露 Client 侧引用稳定快照服务
     `acpActiveSession`（同步响应 `mainRefs` `0 ↔ 1`、会话切换与 Hero profile/工作区变更）。
5. **并发守卫、断流结算与声明产物加固**：
   - `src/lib/session-manager.ts` 在 `prompt` 与 `setConfig` 越过 `await ensureLiveRuntime`
     后重新校验 `running` / `process.isRunning` / `autonomousTurns`，
     防止常驻长连会话在微任务窗口被伴侣自主轮次或并发 `prompt` 抢占时误写 `user` 条目或覆写配置状态；
     放行已启动伴侣自主轮次在 `sessions: false` 切换后继续 `pushAutonomousUpdate` / `finishAutonomousTurn` 收口并
     在轮次回到 `idle` 后立即休眠可恢复子进程；同时修复 `stopRuntime` 在前一个子进程仍在 `disposeEofGraceMs` 排空
     期时若会话迅速重新唤醒并再次休眠会提前返回旧 `stopping` 而遗留新子进程的边界缺陷。
   - 新增 `tsconfig.types.json` 与 `build:types` 脚本，
     在不改动模板策略守卫文件的前提下生成并打包 `lib/companion.d.ts` 与 `lib/session-protocol.d.ts`。
- 新增与扩展测试：`fixtures/fake-agent.mts`、`test/config.test.mts`、`test/acp.test.mts`、`test/client-turns.test.mts`、
  `test/settings.test.mts`、`test/companion.test.mts` 与 `test/client-session.test.mts`（全量 269/269 通过，
  含 `sessions: false` 轮次中途切换结算与休眠、微任务抢占竞态及 `./companion` 虚拟消费者 `tsc` 编译回归）。
- 已执行检查：`pnpm --dir plugins/dsh-acp-agents run test`（269/269 单测通过）、
  `pnpm --dir plugins/dsh-acp-agents run typecheck`（`tsc` 零错误）、
  `node plugins/dsh-acp-agents/scripts/build.mjs --check`（全部构建产物一致）、
  `npm pack --dry-run --json ./plugins/dsh-acp-agents`（确认包含 `lib/companion.d.ts` 与 `lib/session-protocol.d.ts`）、
  `python3 -B plugins/dsh-acp-agents/docs/scripts/reflow md --check`、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`、
  `node tools/dsh-plugin-ts/sync-template.mts --check plugins/dsh-acp-agents` 与厂商中立性检索均通过。

## 2026-12-10 协议内核收敛、跨仓共享包迁移、详情页运行时设置面板与 `0.2.2` 仅维护冻结

围绕维护成本收敛与插件详情页可配置性完成三步重构并依次验证提交：

1. **单次委派收敛到 `AcpSessionProcess`（`f14add2`）**：
   - 在 `src/lib/acp-core.ts` 抽取 `spawnAcpChild`，扩展 `src/lib/acp-session.ts` 的启动/权限/收尾钩子，
     将 `src/lib/acp.ts` 改为薄包装（净减 244 行），消除双份 ACP 进程与 JSON-RPC 状态机。
2. **迁移至工作区共享客户端包（`c93fd3e`）**：
   - 接入 `@miorin/dsh-voice-dictation` 与 `@miorin/dsh-sidebar-anchors`，
     移除本地重复的 `src/client/voice/{types,capture,runtime,insert-draft}.ts`、
     `src/client/collapsed-anchor.ts` 与 `src/client/sidebar-space.ts`（净减 1,208 行），
     保留现有 `order: 10` / `windowsOrder: 30` 坐标与全部交互细节。
3. **插件详情页图形化运行时设置面板与 `dsh-0.2.2` 冻结**：
   - 新增 `src/lib/runtime-settings.ts`（独立 `acp_settings` storage domain，
     `layout: 'single'`，零运行时 `@deepseek-ai/*` 导入），在 `src/lib/session-routes.ts` 暴露鉴权
     `GET`/`POST /api/acp-agents/settings` 并对 `/api/acp-agents/sessions/*` 动态门控；
     在 `src/lib/provider.ts` 与 `src/lib/session-manager.ts` 动态读取委派权限、交互式会话权限、
     空闲休眠时长与收起态按钮开关，修改即时热生效，不重启 Host 也不中断运行中轮次。
   - 新增 `src/client/settings-locales.ts`（8 语完整词条 + `withKnobsLabels`）与 `src/client/settings.tsx`
     （`plugins.bundle.config` 槽位，`@miorin/dsh-plugin-knobs-ui`），
     并通过 `AcpSessionStore.notifySettingsChanged` 联动前端实时显隐。
   - 在 `AGENTS.local.md`、`DESIGN.md`、`README.md`、
     `README.zh.md` 与 `CHANGELOG.md` 同步记录详情页设置与 `dsh-0.2.2` 仅维护冻结策略。
   - 新增 `test/settings.test.mts` 并扩展 `test/host.test.mts`，覆盖设置持久化与重开恢复、
     18 组非法/越界载荷原子 `400` 拒绝、`sessions` 开关实时门控（含 `config.sessions: false` 冷启动开启、
     SSE 断流与空闲休眠）、委派与运行中交互会话权限即时生效、
     8 语词条完整性及 React 19 `AcpSettingsPanel` 渲染与交互回归。
- 已执行检查：`pnpm --dir plugins/dsh-acp-agents run check`（252/252 单元测试通过、`tsc` 零错误、全部产物一致、
  `scripts/sync-types.mjs --check` 匹配 `DSH 0.2.3-alpha.4 / cordis 4.2.0-alpha.3`）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`、
  `node tools/dsh-plugin-ts/sync-template.mts --check plugins/dsh-acp-agents`、
  `node tools/dsh-plugin-ts/check-inject.mts --strict plugins/dsh-acp-agents` 与
  `npm --prefix plugins/dsh-acp-agents pack --dry-run` 全部通过；未启动 DSH Desktop 实机窗口执行人工点击冒烟。
- 2026-12-10 发版前 DSH `0.2.3-alpha.4` Web 无头浏览器金丝雀检查
  （`node tools/dsh-plugin-canary/cli.mts dsh-byo-service-hosts dsh-acp-agents dsh-atlas-runtime dsh-atlas-atlas --prebuilt --plugins-page`）
  2/2 批次全部通过：独立加载批（`dsh-acp-agents`、`dsh-byo-service-hosts`、`dsh-atlas-atlas`，`active=332`、
  `selectorDrifts=0/18`）与聚合加载批（`@miorin/dsh-atlas-runtime@0.2.0`，`active=322`、
  `selectorDrifts=0/17`）在 `hero`、`session` 与 `plugins` 三个阶段均实现零退槽、零崩溃、零模块错误与零选择器漂移。

## 2026-12-09 左侧栏收起态左上方「新建 ACP 对话」按钮

为交互式 ACP 会话补齐与 DSH 原生收起态一致的左上方全局新建入口：

- `src/client/react-dom.d.ts`、`src/client/collapsed-anchor.ts`、`src/client/collapsed-new-session.tsx`、
  `src/client/session-styles.ts` 与 `src/client/index.tsx`：
  - 在 `layout` 作用域下注册 `shell.overlay`（`id: 'acp-sessions-collapsed-new'`），
    挂载 `AcpCollapsedNewButton` 并通过 `store.start(false)` 保持对 `snapshot.unavailable` 与后台队列状态的感知；
    `sessions: false`（HTTP 404）时自动隐藏并清理锚点。
  - `useCollapsedNewSessionAnchor` 适配三类收起态布局：macOS Desktop / 窄屏抽屉（`header-seat`，
    插入 `[data-shell-leading]` 且位于 `dsh-collapsed-sidebar-status` 状态胶囊之前，
    动态更新 `--dsh-frame-leading-clearance`）、Windows 自定义标题栏（`windows-caption`，
    紧随原生按钮与状态条定位并更新 `--dsh-windows-menu-start`）以及 Web 56px 窄栏（`rail`，
    等待 `data-sidebar-scrollport` 移除后再插入原生新建按钮下方）。
    `isRelevantFrameMutation` 过滤对话流与 `.acp-body` 变更，避免流式输出触发布局读取。
  - `AcpNewConversationIcon` 直接复用 `@deepseek-ai/dsh-client-ui-primitives` 的 `IconNewChatOutlineRegular`（`16px`
    / `18px`）与右下角 `IconAgentPresetOutlineRegular`（`10px` / `11px`），经同心径向透明 `mask-image` 镂空隔离，
    不复制上游私有 SVG 源码；点击执行 `store.select(undefined)` 与 `layout.selectPanel('acp-sessions')`，
    直接回到 ACP Hero 准备页且不创建记录或启动子进程。
- `fixtures/ui-primitives-stub.mts` 与 `test/client-session.test.mts`：
  - 为测试加载桩补齐 `react-dom` `createPortal` 透传，并在单测中覆盖 `shell.overlay` 注册与卸载、
    `header-seat`（含全屏切换、`inert` 抽屉、流式噪声过滤、与 `dsh-collapsed-sidebar-status` 共存顺序及 CSS 变量恢复）、
    `windows-caption`、`rail`（150ms 淡出等待与 18/11 图标尺寸）以及 `sessions: false` 禁用隐藏。
- 视觉核验：通过 `tools/render-html.sh` 在亮暗两套主题、
  1x/2.5x 缩放下渲染 `header-seat` 顶栏（含悬停底色）与 56px 窄栏预览图并目视确认右下角 Agent 角标居中清晰、
  未裁切 `+` 与气泡尾角（预览临时文件已随 `scratch/` 清理）。
- 已执行检查：`npm test`（245/245 通过）、`CI=true npm run check`（单测、
  `tsc` 与 17 项产物一致性全部通过）、`npm pack --dry-run --json`、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents` 与 `docs/scripts/reflow md --check` 通过；
  并在 `dsh-0.2.3` 分支同步验证 `0.2.3-alpha.4` 依赖、构建、单测与 `scripts/sync-types.mjs --check`。

## 2026-11-30 左侧栏会话卡片右键上下文菜单与休眠唤醒会话权限保持

补齐左侧栏 ACP 会话卡片的右键上下文菜单，并修复交互式 ACP 会话在休眠、断开、
异常退出或重启经 `session/load` 唤醒后权限模式与配置选项回落为 agent 默认值的问题：

- `src/lib/acp-session.ts` 与 `src/lib/session-manager.ts`：
  - `AcpSessionLaunch` 新增 `restoreConfigOptions`，
    `AcpSessionManager.startRuntime` 在 `session/load` 恢复路径传入会话已保存的 `record.configOptions`。
  - `session/load` 完成后按「`model` → `effort` → 其它配置项 → `mode`（权限模式最后应用，
    避免被模型切换覆盖）」顺序比对当前值，仅对偏移项调用 `session/set_config_option` 并在末尾核验终态：
    若 agent 已保持原值则零冗余 RPC；若旧选项在 agent 升级后下架则记诊断跳过；
    若 `session/load` 省略 `configOptions` 则保留已保存选项快照并尝试恢复；
    若 agent 静默回退已下发选项则严格报错且不写孤立用户条目；
    无历史选项的旧记录在 `session/load` 后回退应用 profile 有效默认值。
  - 在 `config_option_update`、`current_mode_update` 与晋升竞态下的 `setStagedConfig` 后及时调用 `persist()`，
    避免运行期模式变更在重启前丢盘；
    `startRuntime` 在 `session/load` 返回空选项时不再用 `[]` 清空 `record.configOptions`。
- `src/client/session-page.tsx`、`src/client/session-sidebar.tsx`、
  `src/client/index.tsx` 与 `src/client/session-styles.ts`：
  - 抽出共享 `runtimeSummaryText` 与 `buildConversationActionItems`（同步修复不可恢复会话出现双分隔线的问题），
    供主面板顶栏「更多」菜单与左侧栏上下文菜单共用。
  - `AcpSidebarSection` 为每条 `.acp-sidebar-row` 接入右键（`onContextMenu`）与键盘（`ContextMenu` /
    `Shift+F10`）上下文菜单，复用原生 `<Menu contextual portal autoFocus anchorPoint returnFocus>`，
    支持同点（4px 内）重复右键切换关闭、`data-menu-open="true"` 选中高亮、捕获期外部 `contextmenu` 关闭、
    折叠/删除自动关闭，以及经可选 `contextMenus` 服务关闭宿主已开的其它上下文菜单；
    菜单项支持直接重命名（原生 `<Modal>` + `<Input>`，禁空并支持 `Enter`/`Escape`）、以此配置新建对话、
    唤醒/断开进程（不强切面板）与确认删除。
- `fixtures/ui-primitives-stub.mts`、`test/acp-session.test.mts` 与 `test/client-session.test.mts`：
  - 新增 Host 回归测试覆盖休眠后 `prompt`/`setConfig`（切其它选项）/`restart(false)` 恢复权限模式+模型+档位并抑制
    回放旧模式、`current_mode_update` 重启持久化与 `session/load` 省略 `configOptions`、已匹配零冗余 RPC、
    旧模型下架跳过且保留模式，以及 agent 静默回退模式的严格拒绝。
  - 新增 Client 回归测试覆盖左侧栏卡片右键与 `Shift+F10` 弹菜单、坐标与 `contextMenus.close()` 协调、
    4px 重复右键切换、休眠/在线/不可恢复三态菜单项与无双分隔线、重命名弹窗（含空值拒绝与回车提交）、
    以此配置新建、唤醒、断开、删除确认与取消、外部右键及折叠关闭。
- 已执行检查：`npm test`（243/243 通过）、`npm run typecheck`（0 错误）、
  `node scripts/build.mjs --check`（全部 17 项产物一致）、
  Electron Node 模式 `scripts/sync-types.mjs --check`（匹配 `DSH 0.2.2-rc.5 / cordis 4.1.0`）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`（`ok manifest, syntax, patch, 8 locales, icon`）
  与 `docs/scripts/reflow md --check` 通过；未在桌面实机图形窗口做人工点击冒烟。

## 2026-11-30 去除 ACP Agents 默认任务与单轮执行时长限制

按产品决定去除单次委派（`ask_acp`、
`/acp-<profile>` 与直接调用 `acp:<profile>`）和交互式多轮会话单轮 prompt 的默认最长时间限制及 24 小时校验上限，
改为默认不限时、显式配置/传参才生效；保留 60 秒启动/配置握手超时（`INITIALIZE_TIMEOUT_MS`）、
交互式空闲自动休眠（`sessionIdleTimeoutMs`）与进程退出宽限：

- `src/lib/deadline.ts`：
  - 新增 `resolveTimeoutMs` 统一处理多级超时优先级（首个非 `undefined` 值生效，`0` 表示显式关闭继承时限，
    全部缺省返回 `undefined` 不限时）。
  - 新增 `scheduleLongTimeout` 按 `MAX_TIMER_DELAY_MS`（`2_147_483_647` ms）分段调度，
    避免显式配置大于 32 位上限的超时在 Node.js `setTimeout` 中溢出误触发；`createAcpDeadline` 改用该调度器。
- `src/lib/config.ts`、`src/lib/tool.ts`、`src/lib/command.ts`、`src/lib/delegation.ts` 与 `src/lib/provider.ts`：
  - 移除 `DEFAULT_TIMEOUT_MS`（15 分钟）与 `MAX_TIMEOUT_MS`（24 小时）；`config.timeoutMs`、`profile.timeoutMs`、
    `config.sessionTimeoutMs` 与 `ask_acp` 的 `timeoutMs` 均接受非负安全整数（省略或 `0` 不限时，正整数不设上限）。
  - 当最终有效超时为 `undefined` 时，不创建定时器也不包装额外的超时 `AbortSignal`；`provider.ts` 在
    `override !== undefined` 时严格遵循调用方解析结果（避免工具调用 `timeoutMs: 0` 被 `profile.timeoutMs` 回退覆盖）。
- `src/lib/acp-session.ts` 与 `src/lib/session-manager.ts`：
  - 移除 `DEFAULT_SESSION_TIMEOUT_MS`（30 分钟），
    `beginPromptTurn` 经 `resolveTimeoutMs(config.sessionTimeoutMs, profile?.timeoutMs)` 计算可选超时；
    `AcpSessionProcess.prompt` 在无有效超时时不挂定时器，有正整数超时时使用 `scheduleLongTimeout`。
- `test/config.test.mts`、`test/tool.test.mts`、`test/provider-timeout.test.mts` 与 `test/acp-session.test.mts`：
  - 新增并更新配置校验、默认不限时（推进模拟时钟 2 小时仍正常运行）、
    `timeoutMs: 0` / `sessionTimeoutMs: 0` 覆盖继承超时、
    以及超过 `2^31 - 1` ms（`2_500_000_000` ms）不提前溢出并在足额到期时触发的回归测试。
- 已执行检查：`npm test`（240/240 通过）、`npm run typecheck`（0 错误）、
  `node scripts/build.mjs --check`（全部 17 项产物一致）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`（`ok manifest, syntax, patch, 8 locales, icon`）
  与 `docs/scripts/reflow md --check` 通过。

## 2026-11-30 交互式会话遵循 DSH 会话细节展示与折叠设置（`ui-chat`）

在不修改 DSH 本体与 Host 协议的前提下，让交互式 ACP 会话界面完整读取并实时响应 DSH 通用设置中的会话细节展示偏好：

- `package.json`、`src/client/index.tsx` 与 `src/client/presentation-policy.ts`：
  - 在 `dsh.client.inject` 声明 `@deepseek-ai/dsh-client-ui-settings`，
    客户端通过可选子作用域 `injectOptional(['configForms'], ...)` 与 `scope.get('configForms')` 安全订阅
    `ui-chat` 共享 `ConfigForm`（避免未在顶层注入时直接读取属性触发 Cordis Proxy 异常，
    且在未挂载 `configForms` 的宿主或卸载时干净回退释放）。
  - 实现 `resolveChatPresentationPolicy` 与 `createPresentationRuntime`，
    严格对齐 `@deepseek-ai/dsh-client-ui-chat` 的归一化与能力表：
    `transcriptView` 四档（`compact`/`standard`/`detailed`/`verbose`）、
    旧值 `normal`/`expanded` 映射 `detailed`、缺省按 `dshDesktop` 回退 `standard`（Desktop）或 `detailed`（Web）、
    `collapseTiming`（`completion`/`next-input`）与 `foldedReplies`（`all`/`final`），相同有效配置保持引用稳定。
- `src/client/session-tool-view.ts`、`src/client/session-transcript.tsx`、
  `src/client/session-page.tsx` 与 `src/client/session-styles.ts`：
  - `groupConversationTurns` 为每轮补充 `hasNonReplyProcess`，区分含工具/思考/通知的过程与仅含助手文本的轮次。
  - `AcpTranscript` 与 `TurnBlock` 按 `ChatPresentationPolicy` 驱动整轮折叠（`verbose` 与停止/报错轮次保持展开不可收起；
    `next-input` 保持最新已完成轮次展开并在 `detailed` 下维持平铺，直至新消息进入 `sending` 发送态或出现下一轮；
    `foldedReplies: 'all'` 在整轮收起时保留阶段助手回复，`'final'` 一并收起）、
    `StepProcessGroup` 显隐与实时详情（`compact` 隐藏实时详情与已结算推理首行预览，
    `standard` 显示实时详情与预览，`detailed` 运行中平铺、历史轮次分组，`verbose` 全程平铺无组头），
    切换模式保留手动开合状态且仅在整轮实际隐藏时重置该轮内部展开项。
- `test/client-turns.test.mts` 与 `test/client-session.test.mts`：
  - 新增归一化、引用稳定性、无关字段抗抖动与卸载重置单测，以及覆盖四档模式动态切换、
    手动展开跨模式保留与收起重置、`dshDesktop` 默认值、`normal`/`expanded` 旧值、
    `foldedReplies`（`all`/`final`）、`collapseTiming: 'next-input'` 发送即收起、
    以及真实 `@deepseek-ai/cordis` `Context` + `Service('configForms')` 代理抛错不变量与挂载/卸载的回归测试。
- 已执行检查：`npm test`（234/234 通过；`client.js` 377.9 KiB）、
  `npm run typecheck`（0 错误）、`node scripts/build.mjs --check`（全部 17 项产物一致）、
  Electron Node 模式 `scripts/sync-types.mjs --check`（匹配 `DSH 0.2.2-rc.5 / cordis 4.1.0`）、
  `npm pack ./plugins/dsh-acp-agents --dry-run --json`（41 项产物正常）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`（`ok manifest, syntax, patch, 8 locales, icon`）、
  一次性 `DSH_HOME` 下 `dsh plugin --profile web add link:...` 与 `list` 安装冒烟通过、
  `docs/scripts/reflow md --check` 通过；未在桌面实机图形窗口做人工点击冒烟。

## 2026-11-30 Hero 界面显式加载 ACP 客户端（预选模型与权限）

在保持「进入 Hero 不自动后台启动进程、不制造空白对话记录」边界的前提下，
于 Hero 界面 ACP 配置旁新增显式加载/关闭暂存 ACP 客户端能力：

- `src/lib/session-protocol.ts`、`src/lib/session-schema.ts` 与 `src/lib/session-manager.ts`：
  - 在 `AcpStateView` 透传 `staged?: AcpStagedSessionView`，新增 `stage`、`unstage`、`stage_config` 三个动作，
    并为 `create` 新增可选 `stagedId`。
  - `AcpSessionManager` 在内存维护暂存 ACP 进程（不建 `ConversationRecord`、不写存储、不入侧栏），支持启动期取消、
    实时 `stage_config`（`session/set_config_option`）、空闲超时自动回收（沿用 `sessionIdleTimeoutMs`）与插件销毁清理；
    发送首条消息带 `stagedId` 时直接把已就绪或启动中的暂存进程无缝晋升为正式对话，保留用户已选的模型、
    推理档位与权限/模式；过期或不匹配的 `stagedId` 严格拒绝而不静默回退默认配置。
- `src/client/session-composer.tsx`、`src/client/session-page.tsx`、`src/client/session-store.ts`、
  `src/client/session-styles.ts` 与 8 份 `locale/*.json`：
  - 抽取 `AcpModeExtraControls` 与 `AcpModelEffortControls` 供对话输入栏与 Hero 复用。
  - 在 Hero 右上 ACP 配置旁新增加载按钮（未加载 `IconPlayOutlineRegular`「加载 ACP 客户端」→ 加载中旋转可点取消
    → 已加载切换为刷新图标 `IconRefreshOutlineRegular`「关闭当前客户端」）；加载就绪后 Hero 输入栏展示权限/模式、
    模型+推理档位及附加配置选择器；点击刷新图标、切换 profile 或切换工作区自动关闭暂存客户端并隐藏选择器。
  - 八语词典同步补齐 `loadClient`、`cancelLoadingClient` 与 `closeLoadedClient`。
- `fixtures/fake-agent.mts`、`test/acp-session.test.mts` 与 `test/client-session.test.mts`：
  - 扩展 `fake-agent` `onInitialize` 支持异步暂停以覆盖启动期晋升竞态；
  - 新增 Host 与 Client 正反对照测试，覆盖按需 `stage`、无空白会话不变量、模型/权限切换、
    非法选项与过期 `stagedId` 拒绝、`unstage` 取消与空闲回收、启动中发消息单进程晋升、
    Hero 按钮图标与选择器显隐流转、失败 `Toast` 以及切换 profile/工作区自动关闭。
- 已执行检查：`npm test`（229/229 通过；`client.js` 367.4 KiB）、
  `npm run typecheck`（0 错误）、`node scripts/build.mjs --check`（全部 17 项产物一致）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`（`ok manifest, syntax, patch, 8 locales, icon`）
  与 `docs/scripts/reflow md --check`；本环境未设 `DSH_INSTALL_DIR` 故 `sync-types --check` 未运行，
  未在桌面实机窗口做人工点击冒烟。

## 2026-11-30 新会话界面导航语义与 ACP Client 创建时机对齐

修复「新建对话」操作与底层 ACP Client 进程启动时机的错配，消除无消息空会话通路：

- `src/lib/session-protocol.ts`、`src/lib/session-schema.ts` 与 `src/lib/session-manager.ts`：
  将 `create` 动作的 `initialPrompt` 收紧为必填非空字符串，缺失或全空白首条消息直接拒绝且不创建记录、
  不启动子进程，移除空白会话启动分支。
- `src/client/session-page.tsx`、`src/client/session-store.ts` 与 8 份 `locale/*.json`：
  移除 Hero 界面的 `startBlank`（`__blank__`、`blankLaunchRef`、
  `launch(false)`）及八语词条；所有「新建对话」入口仅切回 Hero 准备页而不触发 Host 创建，
  Hero 顶栏右上角切换菜单仅在存在历史会话时渲染且仅列出已有历史会话。
- `test/acp-session.test.mts` 与 `test/client-session.test.mts`：
  补充缺失/空白 `initialPrompt` 拒绝的正反对照测试（断言 `400` 错误码及零记录、零子进程不变量），
  并新增客户端回归测试覆盖空列表 Hero 零顶栏按钮、各「新建对话」入口零 Host 调用、
  Hero 切换菜单仅列历史会话及首条消息发送触发创建。
- 已执行检查：`npm test`（225/225 通过；`client.js` 358.7 KiB）、
  `npm run typecheck`（0 错误）、`node scripts/build.mjs --check`（产物一致）、
  Electron Node 模式 `scripts/sync-types.mjs --check`（匹配 `DSH 0.2.2-rc.5 / cordis 4.1.0`）、
  `npm pack --dry-run --json`、`node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`
  （`ok manifest, syntax, patch, 8 locales, icon`）与 `docs/scripts/reflow md --check`；
  未在桌面实机图形窗口做人工点击冒烟。

## 2026-11-30 ACP 工作区选择记忆

- ACP 新建会话只把原生选择器 `onPick` 返回的工作区 ID 存入客户端本地存储。
  刷新后从 DSH 的当前列表解析名称和路径，等列表就绪才判定工作区是否已移除。
  「以此配置新建对话」的路径仅在当前客户端内存中保留。
- `npm test`、`npm run check` 均通过（224 项测试、类型检查、产物一致性与 DSH 类型版本检查）。
  打包 dry run 确认包含客户端产物，骨架检查通过。
- 当前桌面 profile 的本地链接指向含新功能的客户端产物，Inspect 可见原生选择器。
  未在当前图形页面执行点击、刷新或冷启动验收。

## 2026-11-30 解耦交互式 ACP 会话与子进程生命周期（诚实暴露 + 无阻力续聊）

针对交互式 ACP 会话将底层子进程存活态直接等同于对话可用态导致的一系列体验错位，完成 Host 状态机与 Client 交互重构：

- `src/lib/config.ts`、`src/lib/session-schema.ts`、`src/lib/session-protocol.ts`、
  `src/lib/acp-session.ts` 与 `src/lib/session-manager.ts`：
  - 新增可选配置 `sessionIdleTimeoutMs`（默认 15 分钟，`0` 关闭自动休眠）；
    持久化 `canLoadSession` 并在会话摘要/详情透传 `hasSession`、`canLoadSession` 与 `acpSessionId`。
  - `AcpSessionProcess.start` 新增 `AcpResumeUnsupportedError` 并实行严格 `session/load`：
    agent 未声明 `loadSession` 或拒绝 `session/load` 时直接报错，不再静默回退 `session/new` 伪装续聊。
  - `create` 改为校验后立即建立记录（写入首条用户消息与自动标题）并返回 `id`，后台拉起进程；
    `prompt` 与 `setConfig` 对休眠的可恢复会话按需 `session/load` 自动唤醒，唤醒失败不写孤立用户条目并保留草稿。
  - 仅对 `canLoadSession === true` 的空闲会话启用自动休眠（不刷新 `updatedAt`、不写 notice）；
    `canLoadSession !== true` 的会话不自动杀进程，防止静默销毁内存上下文。
  - `cancel` 支持中止启动中进程与两段式强停（首次发 `session/cancel` 且不再写永久 `cancelling` notice；
    二次点击或 `force: true` 强制终止挂死子进程）；以 `disconnect` 替代易混淆的 `close`（不刷新排序、不污染记录）。
- `src/client/session-store.ts`、`src/client/session-page.tsx`、`src/client/session-composer.tsx`、
  `src/client/session-actions.tsx`、`src/client/session-transcript.tsx`、
  `src/client/session-styles.ts` 与 8 份 `locale/*.json`：
  - `summaryDotState` 去除空闲 live 会话亮绿点逻辑，回归对话活动/审批/错误语义；
  - 输入区底栏新增轻量的 `AcpRuntimeBadge` 与「更多」菜单运行态元数据，
    诚实展示进程运行/仅内存保活/休眠自动恢复/不可恢复状态；
  - 休眠可恢复会话始终保留输入框，唤醒失败时保留草稿并展示「以此配置新建对话」恢复条；
    不可恢复离线会话诚实呈现只读提示与预填同 profile/工作区的「以此配置新建对话」按钮；
  - `busy`/`sending` 改为按会话 ID 隔离（`busyIds`/`sendingIds`），Hero 所选工作区与 Agent 提升至 Store 跨切页保持；
    停止按钮在 `cancelling && running` 阶段保持可点并切为「强制停止进程」；追问队列同步监听全量 `state` 状态流转，
    切走会话或切回原生面板后仍自动发出。
- `test/config.test.mts`、`test/acp-session.test.mts` 与 `test/client-session.test.mts`：
  更新受契约变更影响的旧断言，新增 6 组正反对照回归测试覆盖严格 `session/load` 拒退、
  按需唤醒、可恢复空闲休眠 vs 仅内存保活、启动期取消与两段式强停、传统持久化记录补写 `canLoadSession: false`、
  按会话并发隔离、Hero 选型跨切页保持、两段式强停按钮及后台切页自动发队列。
- 已执行检查：`npm test`（223/223 通过；`client.js` 359.5 KiB）、
  `npm run typecheck`（0 错误）、`node scripts/build.mjs --check`（全部产物一致）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`（`ok manifest, syntax, patch, 8 locales, icon`）；
  本环境未设 `DSH_INSTALL_DIR`，`sync-types --check` 跳过，且未启动 DSH Desktop Electron 实机界面做视觉冒烟。

## 2026-11-30 修复真实 Cordis `Context` 下 `remote.speech` 未注入 `remote` 属性访问异常

修复 `src/client/index.tsx` 在未将 `remote` 列入顶层 `inject` 时直接读取 `speechScope.remote?.speech` 导
致真实 `@deepseek-ai/cordis` `4.1.0` 抛出 `cannot get property "remote" without inject`、
进而使 `voiceRuntime.attach` 静默失败且麦克风按钮永不渲染的缺陷：

- `src/client/index.tsx`：移除 `OptionalServiceScope` 上的 `remote` / `pluginNavigation` 直接属性签名，
  `readSpeechRemote` 改为优先调用 `scope.get?.('remote.speech')`（仅通过 `scope.get?.('remote')`
  兼容无点号测试桩）并经 `isSpeechRemote` 校验 `catalog` / `transcribe` 方法；
  `readPluginNavigation` 同样统一经 `scope.get?.('pluginNavigation')` 读取。
- `test/client-session.test.mts`：为同步测试桩的子作用域增加未注入属性 `Proxy` 抛错守卫，
  并新增基于真实 `@deepseek-ai/cordis` `Context` + `Service` 的端到端回归测试，
  覆盖未挂载隐藏、`ClientRemoteService('remote')` + `RemoteNamespaceService('remote.speech')` +
  `pluginNavigation` 挂载与「去准备」跳转、卸载回收，
  以及无父级 `remote` 服务时的独立 `remote.speech` 挂载（同时断言直接访问 `speechScope.remote` 的预期抛错不变量）。

## 2026-11-30 交互式会话补齐语音输入、合并 Model+Effort 选择器、全量原生图标与上下文占用环

在不改动 Host 代码与 DSH 本体的前提下，补齐交互式 ACP 会话界面与 DSH `0.2.2-rc.5` 原生对话在语音输入、
图标体系、合并模型选择器与底部上下文占用环上的细节：

- `src/client/voice/{types,insert-draft,capture,runtime,voice-control}.ts(x)` 与 `src/client/index.tsx`：
  通过 `inject(['remote.speech'])` 与可选 `inject(['pluginNavigation'])` 动态消费 DSH 语音输入 Bundle
  （未挂载时完全不渲染麦克风按钮）；提供 16 kHz 单声道 PCM16 WAV 内存重采样编码、实时 SVG 波形与计时、
  智能中英词界空格插入、录音/转写期间草稿变更防覆盖手动「插入」保护、瞬时转写失败内存音频免重录一键重试、
  以及未准备时跳转 `@deepseek-ai/dsh-experimental-voice-input-bundle` 详情页的「去准备」入口，
  同时覆盖活跃会话 `AcpComposer` 与空白启动 `HeroNewSession`。
- `src/client/session-composer.tsx`、`src/client/session-page.tsx`、`src/client/session-sidebar.tsx`、
  `src/client/session-transcript.tsx` 与 `src/client/session-styles.ts`：将 `model` 与 `effort` 合并为对齐原生
  `ModelSelect` 的单触发器（`IconDataOutlineRegular` + 模型名 + caption 推理档位）及两级钻取菜单（支持 `< 返回`、
  `Escape` 回退根层及超 4 项模型搜索与清空）；`mode` 触发器与菜单项按模式值匹配 `PermissionIconReadOnlyRegular`
  / `PermissionIconWorkspaceWriteRegular` / `PermissionIconAutoReviewRegular` / `PermissionIconFullAccessRegular`
  / `IconPlanOutlineRegular` / `IconShieldOutlineRegular`；补齐顶栏「更多」菜单 5 个操作项图标、
  会话切换菜单 `StateDot` 与新建图标、Profile 面包屑 `IconAgentPresetOutlineRegular` 与下拉箭头、
  Hero Profile 菜单项图标、只读横幅前置状态图标与全新重启图标、对话流 `notice`/`error` 前置图标，
  并将左侧栏入口图标由易撞车的 `IconNewChatOutlineRegular` 改为 `IconAgentPresetOutlineRegular`；
  新增输入卡片下方环形 `AcpContextMeter` 与点开详情面板，停止按钮对齐原生主色圆底加白色圆角方块。
- `locale/{de,en,es,fr,ja,pt,ru,zh}.json`、`fixtures/ui-primitives-stub.mts`、
  `test/client-voice.test.mts` 与 `test/client-session.test.mts`：8 语言词典同步补齐语音与模型搜索词条；
  新增纯函数与 React 集成回归用例（含正反对照：无语音服务隐藏、未就绪跳转、正常录音插入、
  转写期间编辑冲突保护、麦克风拒权、超限拦截、空识别文本及转写失败免重录重试）。
- 已执行检查：`npm run build`（`client.js` 341.7 KiB）、`npm test`（216/216 通过）、
  `npm run typecheck`（0 错误）、`node scripts/build.mjs --check`（产物一致）、
  `node scripts/sync-types.mjs --check`（指向已安装 `/Applications/DeepSeek Harness.app`，
  确认匹配 `DSH 0.2.2-rc.5 / cordis 4.1.0`）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`（`ok manifest, syntax, patch, 8 locales, icon`）、
  `npm pack --dry-run --json`（41 项产物清单正常）、
  一次性 `DSH_HOME` 下 `dsh plugin --profile web add link:...` 与 `list` 实装冒烟通过；沙箱禁止绑定本地端口，
  本轮未启动真实浏览器端口做截图对照。

## 2026-11-30 交互式会话 UI 深度对齐原生（路线 A：P0 + P1）

在不修改 DSH 核心代码的前提下，进一步最大化复用 DSH `0.2.2-rc.5` 原生原语、Component Factory、
`'chat'`/`'conversation'` 词条与 `dsh.conversation.contentWidth` 偏好，补齐两层过程折叠、
原生工具行、轮次尾部操作与用量详情、拖拽安全顶栏、运行态计时及运行期追问队列：

- `package.json`、`pnpm-lock.yaml`、`src/client/locale.ts`、`src/client/index.tsx` 与 8 份 `locale/*.json`：
  接入 `@deepseek-ai/dsh-client-ui-chat@0.2.2-rc.5` 类型依赖与 `dsh.client.inject`，
  绑定并透传原生 `'chat'` 词典（`tChat`）；8 语言词典同步补齐 `cost` 键。
- `src/lib/session-protocol.ts`、`src/lib/session-schema.ts` 与 `src/lib/session-manager.ts`：
  在 `AcpUserEntry` 增补向后兼容的可选字段 `endedAt` 与 `turnUsage`，
  在每轮结束（`idle`/`error`/`close`/退出/启动期中断收敛）通过 `finishTurn` 落盘本轮结束时间与用量快照。
- `src/client/session-tool-view.ts` 与 `src/client/session-transcript.tsx`：
  新增纯函数轮次分组与步骤摘要（`groupConversationTurns`、`summarizeProcessGroup`、`formatProcessGroupTitle`、
  `presentToolRow`、`formatRunDuration`、`formatMessageClock`、`formatCompactTokens`、
  `formatExactTokens`）；主对话流落地两层折叠（已结算 `TurnProcessBar` + `StepProcessGroup`），
  思维正文优先经 `renderFactorySlot('conversation.chat.reasoning.content', ...)` 渲染；
  工具行移除绿色「已完成」文本标签，改用 `[图标] [动词标题] · [截断摘要]`、内联 `diffTotals`（`+N -M`）、
  非零 `ExitCodeBadge` 与运行期 `TextShimmer`。
- `src/client/session-actions.tsx`、`src/client/session-page.tsx`、`src/client/session-composer.tsx`、
  `src/client/session-docks.tsx`、`src/client/session-store.ts` 与 `src/client/session-styles.ts`：
  新增 `MessageIconActions`（复用 `useClipboardCopy`、`Tooltip`；旧轮次悬停显、末轮常显）、
  `TurnUsagePanel`（复用 `MenuSurface` 与 `useDismissOnOutsidePointer` 展示精确 token、
  模型与费用）与每秒刷新的 `AcpRunningStatus`；顶栏改为纯文本当前标题保留 macOS `-webkit-app-region: drag` 拖拽区，
  双击或经更多菜单触发 `InlineEditor` 重命名，`cwd` 迁入提示与菜单头，`startBlank` 从 Hero 卡片迁入右上角菜单；
  同步原生 `localStorage['dsh.conversation.contentWidth']`（含 `storage`/`focus`/`visibilitychange` 与切换会话刷新）；
  Hero 对齐 `FishLogo size={34}`；运行期支持继续输入并经 `AcpQueueDock` 管理追问队列（编辑含 `Esc`/失焦竞态保护、
  删除、立即发送，正常 `running -> idle` 自动发出，主动取消保留队列不自动发出，发送失败回滚并弹 `Toast`）；
  `AcpPlanDock` 改为默认收起并使用原生 `todo.progress.*` 与 `StateDot`；`AcpApprovalDock` 补齐 `StateDot`、
  `aria-busy` 与非编辑焦点下的 `Enter` 放行 / `Escape` 拒绝快捷键。
- `fixtures/ui-primitives-stub.mts`、`test/acp-session.test.mts`、`test/client-tool-view.test.mts`、
  `test/client-turns.test.mts` 与 `test/client-session.test.mts`：新增并更新测试桩与正反对照回归用例，
  覆盖 `endedAt`/`turnUsage` 落盘、轮次分组与步骤摘要、两层折叠、`ExitCodeBadge`、
  `TurnUsagePanel`、`dsh.conversation.contentWidth` 同步、审批快捷键（含修饰键与编辑焦点拦截）、
  运行期追问队列编辑/取消编辑防误提交/删除/停止保留/失败回滚/正常结束自动发出。
- 已执行检查：`npm run typecheck`（0 错误）、`npm test`（210/210 通过；
  `client.js` 252.9 KiB）、`node scripts/build.mjs --check`（全部产物一致）、
  `node scripts/sync-types.mjs --check`（指向已安装 `/Applications/DeepSeek Harness.app`，
  确认匹配 `DSH 0.2.2-rc.5 / cordis 4.1.0`）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`（`ok manifest, syntax, patch, 8 locales, icon`）、
  `npm pack --dry-run --json`（41 项产物清单正常）与 `docs/scripts/reflow md --check`；
  本轮未启动 DSH Desktop Electron 界面做实机视觉冒烟。

## 2026-11-30 增量 SSE 推送、diff 限流、条目 memo 与共享握手协商收敛

消除流式输出期间的 $O(N^2)$ 全量广播与渲染放大，并将单次委派与多轮会话的重复握手/选项协商收敛到共享内核：

- `src/lib/acp-core.ts`、`src/lib/acp.ts` 与 `src/lib/acp-session.ts`：抽出共享的 `initializeAcpConnection`、
  `negotiateSessionOptions`、`validateConfigOptionValue`、`formatStartupRpcError`、
  `authRequiredHint` 与代理对安全的 `truncateSafe`；交互式会话启动阶段同步补上选项落地后的终态复核，
  并统一 `clientCapabilities` 声明；`extractToolFields` 为工具 diff 增加单字段 64 KiB、
  单工具 200 KiB 与 20 条上限，防止超大文件编辑撑爆存储与 SSE。
- `src/lib/session-protocol.ts`、`src/lib/session-manager.ts` 与 `src/lib/session-routes.ts`：
  拆分全局目录版本号 `catalogRevision` 与单会话 `record.revision`；流式文本、思考、
  工具更新与计划变更不再触发目录 `event: state` 广播，且 SSE `/events` 仅向订阅该会话的客户端推送轻量级
  `event: entries` 增量帧（同时带出切换条目类型时被封口的旧流式条目），状态/配置/重命名/结束时仍推送权威全量帧；
  将多处 `[...entries].reverse().find(...)` 改为原地倒序扫描。
- `src/client/session-store.ts` 与 `src/client/session-transcript.tsx`：
  客户端订阅 `event: entries` 增量合并并保留未变更历史条目的引用稳定性；
  将单条对话渲染封装为 `React.memo(TranscriptEntryRow)` + 稳定 `useCallback(toggle)`，避免流式阶段重渲染历史条目；
  SSE 触发 `open` 在线期间跳过操作成功后的冗余 `GET /state` 与 `GET /conversation` 刷新。
- `test/acp-session.test.mts` 与 `test/client-session.test.mts`：新增回归用例覆盖超大 diff 代理对安全截断与条数上限、
  交互式启动选项回退终态校验、`catalogRevision` 隔离与 `event: entries` 增量推送，以及客户端 `entries` 合并、
  陈旧版本忽略与在线 SSE 免冗余刷新。
- 已执行检查：`npm test`（203/203 通过）、`npm run typecheck`（0 错误）、`node scripts/build.mjs --check`（产物一致）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents` 与 `docs/scripts/reflow md --check`；
  本环境未设 `DSH_INSTALL_DIR`，`sync-types --check` 跳过，且未启动 DSH Desktop Electron 界面做实机冒烟。

## 2026-11-30 修复交互式会话超时、流式状态与客户端生命周期正确性问题

修复 5 项交互式多轮会话的状态机与客户端生命周期缺陷，并补齐正反对照回归测试：

- `src/lib/acp-core.ts` 与 `src/lib/acp-session.ts`：`awaitStartup` 支持惰性文案函数，
  修复 `runStartupRpc` 与 `setConfigOption` 提前求值 `budget.reasonOf().message` 导致启动/配置超时误报为取消的问题；
  新增 `AcpSessionProcess.isClosed` 与可测 `startupTimeoutMs`，并按 `< 1s` / `>= 1s` 清晰格式化超时时长。
- `src/lib/session-manager.ts`：
  prompt 超时导致子进程自毁（`process.isClosed === true`）时立即调用 `stopRuntime(id)` 清理 `runtimes`，
  消除残留的 `live: true` 僵尸态（能正常按取消收敛的协作 agent 则保持 `live: true`）；
  在 `agent_message_chunk`、`agent_thought_chunk`、新建 `tool_call` 与 `addPermission` 切换条目类型
  时封口前序 `streaming` 标记（已有工具的穿插 `tool_call_update` 不打断当前流式回答）；
  支持 `storageDomain` 晚于 `connection` 挂载时的响应式补接（合并历史并刷盘内存记录），并动态读取 `workingDirectory`。
- `src/client/session-store.ts`、`src/client/index.tsx`、`src/client/session-page.tsx`、
  `src/client/session-sidebar.tsx`、`src/client/session-styles.ts` 与 8 份 `locale/*.json`：
  将模块级单例 `sessionStore` 改为绑定 `apply(ctx)` 挂载周期的实例（卸载即调用 `store.dispose()` 关闭 SSE 与计时器）；
  `/api/acp-agents/sessions/state` 返回 `404`（即宿主配置 `sessions: false`）时标记 `unavailable`、
  停止打开或重连 SSE、隐藏左侧栏快捷区并在主面板展示 8 语言 `sessionsDisabled` 提示；
  `HeroNewSession` 改用无条件 fallback `useWorkspaces` Hook 并只订阅 `items`。
- `fixtures/fake-agent.mts`、`test/acp-session.test.mts` 与 `test/client-session.test.mts`：
  新增 4 组回归用例（201/201 全部通过），覆盖超时自毁清 `live` vs 协作取消保活、启动/配置超时文案 vs 主动取消、
  条目切换封口 `streaming` vs 穿插工具更新、延迟挂载 `storageDomain` 与动态 `workingDirectory`，
  以及 `sessions: false` `404` 零 SSE 与多次挂载 `AcpSessionStore` 隔离。
- 已执行检查：`npm test`（201/201 通过）、`npm run typecheck`（0 错误）、`node scripts/build.mjs --check`（产物一致）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`（`ok manifest, syntax, patch, 8 locales, icon`）
  与 `docs/scripts/reflow md --check`；本环境未设 `DSH_INSTALL_DIR`，`sync-types --check` 跳过，
  且未启动 DSH Desktop Electron 界面做实机冒烟。

## 2026-11-30 精简 UI 复写，直接复用原生 `workspace.picker` 与 `'conversation'` 词条

按精简原则收敛上一轮原生化改动：不再重写「探索未至之境」/「预览版」等原生文案、删除手写工作区选单与自定义路径弹窗、
删除 `SearchBlock`/`WebBlock` 正则猜测代码，让组件库与词条各归其位：

- `src/client/locale.ts` 与 `src/client/index.tsx`：
  通过 `ctx.locale.bind('conversation')` 复用 DSH 内置的 `'conversation'` / `'common'` 词条；
  声明并透传 `workspace.picker` Factory 所需的 `useWorkspaces` 与 `renderFactorySlot`，删除 `resolveDirectoryPicker`。
- `src/client/session-page.tsx` 与 `src/client/session-styles.ts`：Hero 恢复显示原生 `hero.headline` 与 `hero.preview`，
  点击工作区芯片直接唤起 `renderFactorySlot('workspace.picker', ...)` 并只消费选中项的 `workspace.path`
  （不绑定 DSH 工作区/会话生命周期）；删除 `.acp-modal-input`/`.acp-modal-action` 样式。
- `src/client/session-transcript.tsx`、`src/client/session-docks.tsx` 与 `src/client/session-tool-view.ts`：
  `DiffBlock`、`TerminalBlock`、`ReadBlock`、`CodeBlock`、`JsonTree`、`CommandText`、
  `MarkdownText` 与 `AcpPlanDock` 全部改读 `'conversation'` / `'common'` 原生键；
  移除 `parseSearchResult`/`parseWebTool` 正则猜测与 `SearchBlock`/`WebBlock` 渲染。
- `locale/{de,en,es,fr,ja,pt,ru,zh}.json`：移除全部与原生重名或被删除的键，
  从 122 项精简回 48 项 ACP 专用会话键（`client.js` 产物体积从 225.3 KiB 降至 185.4 KiB）。
- `fixtures/ui-primitives-stub.mts`、`test/client-tool-view.test.mts` 与 `test/client-session.test.mts`：
  清理废弃测试桩并更新用例断言（注入模拟 `conversation`/`common` 词典、`useWorkspaces` 与 `workspace.picker` Factory）。
- 本轮全量检查已通过：`npm run build`（`client.js` 185.4 KiB）、`npm test`（197/197）、`npm run typecheck`（0 错误）、
  `node scripts/build.mjs --check`、`node scripts/sync-types.mjs --check`（匹配 `DSH 0.2.2-rc.5 / cordis 4.1.0`）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents` 与 `docs/scripts/reflow md --check`；
  仍未启动真实 DSH Desktop Electron 界面执行实机渲染冒烟。

## 2026-11-30 主舞台 ACP 会话界面全面对齐 DSH 原生对话原语（方案一）

在不修改 DSH 核心代码的前提下，将 `acp-sessions` 主面板重构为与 DSH `0.2.2-rc.5` 原生 `ConversationRoot`、
`ConversationHeader`、`HeroShell`、`InputBar`、`ApprovalPanel`、`TodoPanel`、`ChatView`、
`ReasoningRow` 与 `RunningStatus` 对齐的单栏对话体验：

- `src/client/session-store.ts`：新增单调递增的 `errorSeq` 供 `<Toast key={errorSeq}>` 复用与重播，
  并修正 `applyState` 仅在首次加载恢复时清除 `error`，避免被动 SSE 目录帧提前消除刚产生的操作报错横幅。
- `src/client/session-tool-view.ts`：新增纯函数解析工具（`thoughtPreview`、`workspaceLabel`、`parseReadLines`、
  `parseSearchResult`、`parseWebTool`、`classifyToolView`），严格按结构证据分类，避免详情重复输出或伪造 HTTP 状态码。
- `src/client/session-docks.tsx`：
  新增停靠在输入区上方的 `AcpApprovalDock`（对齐 `ApprovalPanel.module.css` 琥珀色警告边框、`CommandText`、
  `DiffBlock`、`CodeBlock`、多请求队列计数及操作按钮）与 `AcpPlanDock`（对齐 `TodoPanel.module.css` 玻璃拟态折叠条、
  `done/total` 进度与完成自动收起）。
- `src/client/session-transcript.tsx` 与 `src/client/session-composer.tsx`：移除内联待审批权限，
  已结算权限改用紧凑 `DisclosureRow` 回执；思维行接入 `ReasoningRow` 流式摘要预览；
  工具详情按类型渲染 `ReadBlock`（含 `languageForPath`）、`SearchBlock`、`WebBlock`、
  `DiffBlock`、`TerminalBlock`、`CommandText`、`FileTypeIcon`、`JsonTree` 与 `CodeBlock`（替代裸 `<pre>`）；
  末尾运行指示接入 `TextShimmer` + `FishLogo`；输入卡高度上限与发送态动画对齐 `InputBar`（336px / 34px 圆形发送按钮）。
- `src/client/session-page.tsx` 与 `src/client/session-styles.ts`：
  移除内嵌左抽屉 `.acp-drawer` 与 `.acp-spinner` / `.acp-error-banner`，
  改为单一主滚动容器 + 底部粘性 `acp-composer-seat` + 34px 悬浮回底按钮；
  顶栏增加会话面包屑快捷菜单与 `InlineEditor` 点击原地重命名（带未编辑路径同步与 Esc 失焦竞态保护）；
  Hero 精简为 `WorkspaceChip` 目录菜单（含最近工作区、系统选夹及路径弹窗）+ profile 菜单与共享浮卡；
  瞬时错误改由 `Toast` 锚定输入卡呈现；8 种语言（`de`、`en`、`es`、`fr`、`ja`、`pt`、
  `ru`、`zh`）词典同步新增 19 项并移除废弃 `toggleList`。
- `fixtures/ui-primitives-stub.mts`、`test/client-tool-view.test.mts` 与 `test/client-session.test.mts`：
  补全 `InlineEditor`、`Toast`、`TextShimmer`、`ReadBlock`、`SearchBlock`、`WebBlock`、`CodeBlock`、
  `CommandText`、`FileTypeIcon` 与 `languageForPath` 测试桩并覆盖纯函数正反例与主舞台端到端交互。
- 本轮检查已全部通过：`npm run build`、`npm test`（199/199）、`npm run typecheck`、
  `node scripts/build.mjs --check`、`node scripts/sync-types.mjs --check`（匹配 `DSH 0.2.2-rc.5 / cordis 4.1.0`）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents` 与 `docs/scripts/reflow md --check`；
  未启动真实 DSH Desktop Electron 界面执行实机渲染冒烟。

## 2026-11-30 左侧 ACP 会话列表对齐原生侧栏分区风格

参考 `dsh-background-jobs-sidebar`、`dsh-watched-sessions`、`dsh-preview-file-navigation`、`dsh-session-list-toggle`
与 `@deepseek-ai/dsh-client-ui-workspace` 对齐 `AcpSidebarSection` 与主面板内嵌列表的视觉与交互契约：

- `src/client/session-sidebar.tsx`、`src/client/index.tsx` 与 `src/client/session-styles.ts`：
  改用 `36px` 原生分区标题行（`<h2>`、`14px` `--dsw-alias-label-tertiary`、标题与计数紧跟 16px 右向折叠三角、
  `tabular-nums` 与活跃强调色、右侧 `28×28` 新建图标按钮）、Grid `0fr`/`1fr` 展开/收起过渡与 `[inert]` 隐藏、
  去掉 8 条截断限制并对齐 `32px` 单行会话条目（16×20 前导 `StateDot` 槽位、`14px/20px` 标题、
  `12px/20px` profile 副标签、`@media (hover: hover)` 悬停高亮与原生焦点环）；
  同时按 `usePanelInfo` 仅在激活 `acp-sessions` 主面板时高亮对应侧栏行，
  并统一主面板左抽屉 `.acp-drawer-row` 的行底色与 16×20 状态点槽位。
- 新增 `src/client/sidebar-space.ts`（`observeSidebarSpace`）参照 `list-space.ts` 自适应测算剩余纵向高度，
  写入 `--acp-sidebar-list-limit` 并在极端窄高下安全折叠列表，确保底部设置区可达；
  `sidebar.footer.action` 仅在 `wide` 时渲染。
- `fixtures/ui-primitives-stub.mts` 新增 `Tooltip` 测试桩；`test/client-session.test.mts` 新增标题顺序、
  活跃计数、`inert` 折叠、`usePanelInfo` 面板切换高亮联动与 `.acp-sidebar-action` 新建校验。
- 全量检查通过：`npm run build && npm test`（192/192）、`npm run typecheck`、
  `node scripts/build.mjs --check`、`node scripts/sync-types.mjs --check`（匹配 `DSH 0.2.2-rc.5 / cordis 4.1.0`）
  与 `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`；仍未启动 DSH Desktop Electron 实机渲染冒烟。

## 2026-11-30 合并交互式多轮 ACP 会话（Scheme B 原生界面）

从 `src/lib/acp.ts` 抽出共享 ACP v1 协议层与收尾梯子 `src/lib/acp-core.ts`，
在其上构建长期交互式会话运行器（`src/lib/acp-session.ts`）、
持久化管理器（`src/lib/session-manager.ts`，存储于 `acp_session` storage domain）、
Schema 校验（`src/lib/session-schema.ts`）与 Server-Sent Events 路由（`src/lib/session-routes.ts`：
`GET /api/acp-agents/sessions/{events,state,conversation}` 与 `POST /action`）。
Config 新增可选字段 `profile.sessionPermission`（`'ask' | 'allow' | 'reject'`）及顶层 `sessions`、`defaultCwd`、`sessionTimeoutMs`。
Client 按 Scheme B 接入 DSH 原生槽位（`sidebar.panellist` `acp-sessions`、`main` `acp-sessions`、
`sidebar.footer.action` `acp-sessions-sidebar`），使用 `UserMessageBubble`、`MarkdownText`、`DisclosureRow`、
`DiffBlock`、`TerminalBlock`、`JsonTree`、`PathLabel`、`StateDot`、`Menu`、`Modal`、`Input`、`SegmentedControl`、
`Button` 与 `FishLogo` 原语，同步补齐 8 种语言（`de`、`en`、`es`、`fr`、`ja`、`pt`、`ru`、`zh`）翻译，
不注册 `sidebar.right.pane.tab`。

- `fixtures/fake-agent.mts` 扩充 `loadSession`、`loadSessionError`、`loadSessionReplayUpdates` 与 `onLoadSession`；
  新增 `fixtures/ui-primitives-stub.mts` 在 Node 单测中为 `@deepseek-ai/dsh-client-ui-primitives` 提
  供轻量 React 测试桩。
- `test/acp-session.test.mts` 新增 7 组单元测试：覆盖 `extractToolFields`（diff/终端输出/位置/`rawInput`）、
  多轮对话与 `initialPrompt`/`rename`/中断恢复/`delete`、
  `session/load` 恢复与回放通知抑制/`AcpRpcError` 回退 `session/new`/主动 `fresh` 重启、
  `ask`/`allow`/`reject` 权限策略与防重复结算/取消清算、
  分组 `configOptions` 与严格 `boolean` vs 字符串 `'true'`/`'false'` 选择器、400_000 字符 `TEXT_LIMIT`、
  `protocolVersion !== 1` 拒绝、`-32000` 登录提示、EOF 优先收尾、prompt 超时取消，
  以及 SSE `/events`（含 50ms 流式合并与 `?sinceRevision=N` `204` 响应）。
- `test/client-session.test.mts` 新增 4 组单元测试：覆盖 Scheme B 槽位与无右侧栏标签页验证及卸载清理、
  `AcpPanelIcon` 无包装直出图标、`AcpSidebarSection` 收起隐藏与点击跳主面板、
  `AcpTranscript`/`AcpComposer` 原语渲染与失败草稿保留、以及 `AcpSessionStore` SSE 与失效 `activeId` 清理。
- `test/client-activity.test.mts` 同步检查 `acpAgents` 与 `acpSessions` 两套 8 语言词典键
  名及占位符一致性（9 组用例全过）。
- 全量验证通过：`npm run build && npm test`（192/192 单元测试全部通过）、`npm run typecheck`（0 错误）、
  `node scripts/build.mjs --check`、`node scripts/sync-types.mjs --check`（匹配 `DSH 0.2.2-rc.5 / cordis 4.1.0`）、
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents`（`ok manifest, syntax, patch, 8 locales, icon`）
  与 `node tools/check-md-links.mts`（5 篇 Markdown 0 断链）；原独立右侧栏插件 `plugins/dsh-acp-session`
  已按规范归档至 `archive/plugins/dsh-acp-session/`（快照 `71aac3d`）并移除原目录。
- 本轮未启动真实 DSH Desktop Electron 界面做实机渲染与交互冒烟。

## 2026-11-29 斜杠命令启动时通知父 Agent

`src/lib/command.ts` 在委派启动成功后通过 `agent.inject()` 注入一条 user-role context：
source 为 `acp-command`、`form: 'notice'`，内容含命令、profile 标签、子 agent 名和完整任务，summary 截断到 120 字符。
`inject()` 不唤醒空闲 driver，notice 在下一个 pre-step 进入模型上下文；注入失败只记警告，不影响命令的成功回执。
8 个 locale 增加 `context` 与 `contextSummary` 文案。

`test/command.test.mts` 增加启动 notice 的 source 形状与内容、中文文案、以及 `inject()` 抛错降级的断言。
`npm run check` 通过：181/181 测试、`tsc`、构建产物与设置 `DSH_INSTALL_DIR` 后的类型 pin；
未在 DSH 桌面/Web 输入框中做实机冒烟。

## 2026-11-29 斜杠命令增加 `acp-` 前缀

`src/lib/command.ts` 新增 `COMMAND_PREFIX`（`'acp-'`）与 `profileCommandName()`，
将按 profile 注册的斜杠命令名统一改为 `/acp-<profile>`（默认配置下为 `/acp-codex`、`/acp-claude`、`/acp-antigravity`）。
由于 `acp-` 命名空间本身避开了 DSH 内置及客户端保留命令名，移除原有的 `RESERVED_COMMAND_NAMES` 跳过分支，
保留单条注册异常的捕获与警告隔离。

`test/command.test.mts` 更新为断言 `acp-` 前缀注册、与内置命令同名的 profile id（如 `goal`、`plan`、
`model`）可无警告注册为 `/acp-<id>`、`/acp-codex` 冲突隔离、中英文错误提示、语言切换重注册与真实 Cordis 延迟激活清理。
`npm run check`（180 项测试、`tsc`、构建产物与设置 `DSH_INSTALL_DIR` 后的类型 pin）、
`node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents` 与 `npm pack --dry-run --json`（35 个文件）均通过；
未在 DSH 桌面/Web 实际输入框中做实机冒烟。

## 2026-11-29 按 profile 注册斜杠命令与共享委派生命周期

从 `src/lib/tool.ts` 抽出共享委派生命周期 `src/lib/delegation.ts`，
由 `createTool` 与新增的 `src/lib/command.ts` 共用，保留 `ask_acp` 原有可观察行为。
Host 在 `apply` 中通过可选 `ctx.inject(['commands'], ...)` 注册每个 profile 的同名命令，
不在静态 `inject` 中声明 `commands`，确保无命令服务的无头宿主照常挂载 provider 与 `ask_acp`。

8 个 `locale/*.json` 新增 `command` 段，Host 从可选 `settings` 服务的 `locale` 命名空间读取语言，
并监听 `settings/document-updated` 经 `queueMicrotask` 重新注册（先释放旧 disposer）。
命令运行共用 `openActivityStore`，以 `command:<commandId>` 发布进度卡片，标题取首行（最多 80 个 Unicode 码点，
空则 `ACP <label>`）。

`test/command.test.mts` 覆盖 11 项用例：无 `commands` 服务时工具与 provider 正常挂载、
双 profile 注册、8 个保留名跳过并警告、`profiles: []` 与 `maxDepth: 0` 跳过、单条注册异常隔离、
空输入/附件/深度满/启动失败报错、`delivery: 'parent'` 后台启动与 profile 默认项/约束/活动卡片、标题截断与回退、
中/日/8 语言本地化与语言切换重注册不泄漏 disposer，以及真实 Cordis `Context` 上的延迟激活与卸载清理。
全部 180 项单元测试、`npm run typecheck`、`node scripts/build.mjs --check`、`node scripts/sync-types.mjs --check`（在
设置 `DSH_INSTALL_DIR` 的 DSH shell 中）与 `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents` 通过。
未在 DSH 桌面/Web 实际输入框中做实机交互冒烟测试；两项新 devDependency 已按 `0.2.2-rc.5` 离线安装并写入锁文件。

## 2026-11-29 权限拒绝后的空完成诊断与委派约束

2026-11-29 的 Antigravity 委派在请求 `BypassSandbox` 提交文档时被 `permission: reject` 拒绝。
Antigravity 把权限拒绝作为该步骤的错误，以 `end_turn` 结束且未产生 `agent_message_chunk`；
`settle()` 原先在 `completed` 下不写诊断，父会话只收到「没有留下消息」。

现在 `settle()` 在 `completed`、输出为空且 `permissionsDenied > 0` 时返回
`ACP run completed without a final message; N permission request(s) denied...` 诊断。
每条委派 prompt 末尾自动附加约束：工作区内的 git 与构建命令不要请求绕过沙箱；权限被拒后继续可做的部分并写文字报告。

进程内 ACP 夹具覆盖三种情况：拒权后空完成保留诊断、拒权但有最终文本时不写诊断、无拒权的空完成不加诊断。
工具入口的用例确认约束确实进入子进程 prompt，原任务文本仍位于开头。
`npm test` 与 `npm run check` 通过 169 项测试；类型、生成物、DSH 类型钉住、脚手架与打包清单检查通过。

## 2026-11-29 多智能体菜单中的 ACP 展开卡

当前桌面版 DSH `0.2.2-rc.5` 重新启用本地插件后，Client Inspect 确认 `acp-activity` 位于根会话目录的 footer，
顺序为 `-10`，排在共享任务前。
输入区 `conversation.input.dock` 的条目中已没有 ACP。
桌面版的 external 目录行保持只读，插件卡片显示在目录下方。

独立 Chrome 158 浏览器夹具加载构建的 `client.js`、React DOM 18.3.1 和桌面版主题 CSS，模拟 footer 与活动响应。
在 360px 和 288px 两种菜单宽度分别验证了浅色与深色。
Tab 可聚焦卡头，Enter 和空格可开合；打开第二张同名卡会收起第一张。
长标题、名字、模型和工具名可换行，四组均无横向溢出或浏览器异常。

![浏览器夹具中的 ACP 卡片展开示例](assets/acp-activity-menu-card.png)

`npm test` 和 `npm run check` 均通过 166 项测试，包括同名并发任务、运行转终态、
父会话转为空闲、权限变化、历史恢复和父会话答案投递。
构建产物、TypeScript、DSH 版本钉住和八种语言清单均通过检查。

## 2026-11-29 后台收尾、历史恢复与 ACP 配置回归

测试使用 DSH `0.2.2-rc.5` 的 `SubagentRuntime`、Cordis `4.1.0` 和进程内 ACP 夹具。

- 后台 prompt 在 20 ms 预算内返回，子进程到 80 ms 的 EOF 宽限结束才退出。
  父会话通知和活动行均保留完成或取消结果。
  另让 prompt 持续到 65 ms 超时，通知仍为 `aborted`，保留时限、部分答案和 usage，历史标记超时。
- 真实 Cordis Loader 停用再启用同一条目，新加载的代码能读到原后台任务。
  任务结束后，父会话收到答案，活动端点返回一条 `completed`，再次重载仍可读。
  存储测试使用真实 `DomainFacility` 和内存后端，覆盖插件停用期间完成、写入与重载交错、
  存储恢复后补写，以及不同作用域的历史隔离。
  持续离线且插件保持停用时，以虚拟时钟验证 30 秒后释放待交接的终态。
- 通过 `sessionOptions` 选中 B 模型后，专用 `effort` 可以使用 B 新增的 `high`。
  无效值报错时列出 B 的档位，夹具未收到 prompt。
  另验证专用字段优先级以及普通配置项的相对顺序。
- 协议版本、配置、超时或取消导致启动失败时，若进程回收也失败，错误中带有安全清理诊断。
  工具入口的超时仍报告实际时限，主动取消仍抛出 `AbortError`，两者都避开夹具的底层异常文本。
- `maxOutputChars` 在单个分片和跨分片的代理对上按 Unicode 码点计数，保留完整前缀和省略数。
  夹具还覆盖输出已满后收到代理对，以及两条助手消息各自的额度。
  另对混合中文、emoji、组合重音和行分隔符的文本检查 108 种额度与分片位置组合。
- 客户端夹具为空闲会话的首读和下一次读取注入 503，两个插槽共用退避重试，恢复历史后停止轮询。
  本次故障注入使用虚拟时钟，当前桌面页的 Client Inspect 确认原生菜单页脚已注册 `acp-activity`。

`npm test` 和 `npm run check` 均通过 163 项测试，类型、生成物和 DSH 版本检查通过。
`npm pack --dry-run --json` 列出 32 个文件，脚手架检查通过清单、8 种语言、图标与补丁配置。

## 2026-11-29 委派进度与 Unicode 分帧

当前桌面 profile 重新启用本地链接的插件后，Client Inspect 在子代理菜单页脚和输入框上方均返回活动的 `acp-activity` 条目。
通过本会话的 `ask_acp` 后台委派「核对 Unicode 分隔符」，选择 `codex`、`gpt-6.2-astra` 和 `low`。
Astra 调用一次工具，最终返回 `0x22, 0x41, 0x2028, 0x42, 0x2029, 0x43, 0x22`。
Host 的终态记录含该标题、模型、`completed`、一次工具调用，起止时间相差 22.919 秒。

另在一次性 DSH Web profile 中由脚本驱动父模型发出 `ask_acp`，子代理使用默认 Codex ACP 适配器连接真实 `gpt-6.2-astra`。
任务「核验 Unicode 换行」在原生子代理菜单中保留 `agent-1` 名称。
菜单的「ACP 任务」同时显示模型、进行中的 `node frame-check.mjs` 和 1 次工具调用，计时从 `0:06` 变为 `0:07`。
20.511 秒后，同一条目变为「已完成」，刷新再打开菜单仍显示 `0:20`。
父会话收到子代理的完成通知 `LF_FRAMES=1; LITERAL_SEPARATORS=2`。

| 运行中 | 已完成 |
| --- | --- |
| ![Astra 正在执行 Unicode 检查](assets/acp-activity-running.png) | ![同一任务完成后的耗时和工具次数](assets/acp-activity-completed.png) |

分帧测试通过进程管道夹具控制实际字节边界。
包含原始 U+2028、U+2029、U+0085、中文和 emoji 的 JSON 逐字节写入，断言最终文本逐字符一致。
另将使用 JSON 转义 `\u2028` 和 `\u2029` 的两个帧合并在同一块，分别使用 CRLF 和 LF 结尾，断言顺序和内容。
坏的尾帧会保留之前的有效文本。单独的 CR 不构成消息边界。

`npm test` 与 `npm run check` 各通过 139 项测试。
类型包与 DSH `0.2.2-rc.5`、Cordis `4.1.0` 一致。脚手架检查涵盖 manifest、补丁、图标与八种语言。
`npm pack --dry-run --json` 列出 32 项，包含 Host、Web 入口、活动存储模块和两张截图。
另用真实 Cordis 作用域、Connection、Storage Domain 和 JSON 后端延迟打开存储，
通过 `ask_acp` 调用和进程内 ACP 夹具完成短任务。
重开 Host 后，所有者能读取已完成记录，在途状态已清除；访客读取返回 403。

## 2026-11-29 委派回归

本轮使用 DSH `0.2.2-rc.5` 的 `SubagentRuntime` 和进程内 ACP 夹具。
先提交 17 个用例（`86a18e4`），在原实现上复现 16 项失败，模型与 effort 优先级的对照用例通过。
修复后补充两个经 `ask_acp` 入口运行的集成用例。
`npm test` 和 `npm run check` 均通过 113 项测试，包括原有的 94 项。
类型和构建产物检查通过，类型包与已安装的 DSH 版本一致。
脚手架检查通过，`npm pack --dry-run --json` 列出了 27 个条目，包含 Host 入口和 ACP 运行模块。

- 配置回执给出不同值、后续选项重置已有值，或紧随回执的配置通知移除选项时，均在发送 prompt 前失败。
  实际工具入口请求 `mode=plan`、夹具报告 `default` 时，调用错误包含选项 id、请求值和实际值，
  夹具记录中没有 `session/prompt`。
- 工具入口收到夹具的会话初始化文本、匿名进度消息、仅以 `tool_call_update` 出现的工具调用、
  `FI` 与 `NAL` 两段答案以及回执后的文本。
  最终返回 `FINAL`。协议层用例另外覆盖空答案、拒绝、远端与本地取消，以及 RPC 错误回执后的迟到分片。
- 在正常答复和拒绝答复后，让夹具的 `waitForExit` 抛错。
  `wait: true` 调用报错，后台调用先返回 `started`，父会话随后经 `steer` 收到 `stopReason: error`。
  两种方式均保留答案和清理诊断，拒绝答复还保留 `refusal`。
  四种组合都只执行一次 EOF 和一次升级终止。

## 2026-11-28 夹具测试

当日环境为 DSH 桌面版 `0.2.2-rc.5` 和 OpenCode 2.3.2。

`npm run check` 通过（`DSH_INSTALL_DIR` 指向已安装 DSH `0.2.2-rc.5`）：

- `node --test` 共 94 个测试，覆盖进程内 ACP 夹具和 DSH 子代理运行时。
- 模型与 effort 的回归用例覆盖同 id 的 `sessionOptions`、后续设置重置已选值、
  选项消失及配置回执缺失；失败时检查 prompt 未发送。
  另验证配置响应前后紧邻的 `config_option_update` 按到达顺序替换当前会话的配置，其他会话的更新不参与选择。
- 无 `messageId` 时，依次发送 `checking`、工具调用、`FI`、`NAL`，输出上限为 8，父调用收到 `FINAL`。
  其他用例覆盖显式 id 跨工具调用、工具状态更新穿插文本，以及结尾空消息。
- 配置与 Host 接线用例覆盖：profile 校验、默认值、重复 id、未知字段、已移除的 `rootOnly`、`maxDepth` 与收尾宽限校验、
  空 `sessionOptions` 键值拒绝（同时允许空 `env` 值）、provider 诚实声明 `agentOptions: false`、
  自定义 `toolName` 的日志与参数错误，以及并发调用通过私有 `WeakMap` 传递各自 `model`/`effort` 覆写。
- `ask_acp` 工具生命周期用例建模了 `SubagentManager` 发布后解绑启动信号的真实契约，覆盖：
  并发安全声明 `isConcurrencySafe`、启动期 `wait: false`/`wait: true` 响应调用方取消并抛 `AbortError`、
  发布后 `wait: false` 脱离调用方信号独立运行且保留全程 `timeoutMs`、
  发布后 `wait: true` 通过 `activation.dispose()` 响应取消与超时、启动与发布竞态回滚、以及定时器和监听器清理。
- 通过本版本 DSH 的 `SubagentRuntime` 注册并直接调用 provider。
  握手停在 `initialize` 或 `session/new`、以及 prompt 已产出部分文本时，均受 profile 或插件默认的 40 ms 预算约束。
  用虚拟时钟检查成功和启动失败后的定时器清理。
- 同一测试通过 `ask_acp` 延长与缩短预算。
  一个 500 ms 的调用在宿主准入和 prompt 各耗时不足 500 ms 时仍按总时限取消。
  另一个后台调用经父会话 `steer` 收到 `subagent-settled` 消息，含 `aborted`、
  65 ms 超时诊断、部分文本和 `17 tokens used`。
  手动取消仍报告普通取消。
- `wait: true` 收尾回归通过 `SubagentRuntime` 启动立即答复的 ACP 夹具，等到 stdin 的 EOF 后推进虚拟时钟。
  在 80 ms 退出宽限内分别让 20 ms 超时和调用方取消先发生。
  工具等进程回收后按首个原因拒绝，两种错误均附完整答案。
  对照组的 100 ms 预算长于退出宽限，清理完成后正常返回。
  工具层另覆盖结果先兑现、`dispose()` 仍在等待时的取消。
- ACP 客户端用例覆盖：模型/effort/额外 `sessionOptions` 选择、空配置选项时的清晰报错、
  协议版本不符、已 abort 的 startup 不悬挂、异步 `stdin` `EPIPE` 错误、
  同步/异步 `spawn` `ENOENT`/`EACCES`（含 stdout 先关闭竞态）不被掩盖、字符串 JSON-RPC 请求 ID、
  取消中的权限请求一律回 `cancelled`、正常 `reject`/`allow` 策略选择、登录提示仅在适用阶段且认证错误（`-32000`）时出现、
  流式输出有界截断、`sessionId` 过滤、`messageId` 切换保留最后一条非空消息、`max_turn_requests` 诊断、
  `clientInfo.version` 与 `package.json` 同步、以及 4096 字节 UTF-8 诊断截断契约。
- 立即调用 `dispose()` 时，已收到和取消后才送达的权限请求都得到 `cancelled`。
  虚拟时钟验证不响应的子进程在原 40 ms 宽限内先收到 EOF，再被强制终止。
  EOF 后送达的权限帧不会触发写入。
- 收尾阶梯用例覆盖：协作退出只记录 `eof`、忽略 stdin 升级 `terminate`、
  直接子进程 EOF 退出但托管进程范围仍有残留后代时升级 `terminate`、`disposeGraceMs` 后留出 SIGKILL 收割窗口、
  `waitForExit` 返回 `false` 或抛错时拒绝 `dispose()`、以及直接调用 `run.dispose()` 确定地取消并结算为 `aborted`。
- `tsc` 类型检查通过；`scripts/build.mjs --check` 确认 `index.js` 与 `lib/` 与源码一致；
  `sync-types --check` 确认类型依赖钉在 DSH `0.2.2-rc.5` / Cordis `4.1.0`；
  `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-acp-agents` 与 `npm pack --dry-run --json` 通过。

## 系统管道上的取消与超时

本轮另用构建后的 provider 直连一个本地 Node.js 测试进程，走操作系统 stdin/stdout 管道。
子进程先发送 `partial`，在收到 `session/cancel` 后等 15 ms，再发权限请求。
只有收到 `cancelled` 应答并读到 EOF 才以 0 退出。
使用 250 ms 运行预算和 500 ms 退出宽限时，结果为 `aborted`，诊断为 `ACP pipe timed out after 250 ms`，
保留 `partial`，子进程退出码为 0，强制终止次数为 0。

## 真实 OpenCode（新收尾阶梯）

用构建后的 `lib/acp.js` 直接驱动 `opencode acp`，临时 `HOME`、空临时工作目录，
请求模型 `opencode/deepseek-v4.1-flash-free`，prompt 要求只回复 `OK`：

- 结果：`{"stopReason":"completed","output":[{"type":"text","text":"OK"}]}`，无诊断。
- `dispose` 耗时 5 ms，进程事实只有 `exit`：OpenCode 在 stdin 关闭后自行退出，没有升级信号。
- 仍走 `initialize` → `session/new` → `session/set_config_option` → `session/prompt`。

## 真实 Codex 适配器（新收尾阶梯）

`npx -y @agentclientprotocol/codex-acp` 2.12.1，`gpt-6.2-sol` / `low`，同样只要求回复 `OK`：

- 结果：`completed`，输出 `OK`。
- `dispose` 耗时 2011 ms，进程事实只有 `exit`。
  这 2 秒是官方收尾方式给子进程的 flush 窗口；旧实现会在关 stdin 后立即终止它。

## 会话模式（0.1.2）

三家适配器都没有使用 ACP 的 `session/set_mode`，而是把模式暴露成 `session/new` 里的 `category: "mode"` 配置项：

| 适配器 | 可选值 | 默认 | 本插件设置 |
| --- | --- | --- | --- |
| Claude | `default`、`acceptEdits`、`plan`、`auto`、`bypassPermissions` | `auto` | `auto` |
| Antigravity | `default`、`accept-edits`、`auto`、`plan` | `default` | `auto` |
| Codex | `read-only`、`workspace-write`、`agent`、`agent-full-access` | `agent` | `agent` |

在临时工作目录里各跑一次「创建 `ok.txt`，内容 `OK`」，插件侧 `permission: reject`：

- Antigravity `mode: auto`：`completed`，文件存在（`OK`）。
- Claude `mode: auto`：`completed`，文件存在（`OK`）。
- Codex `mode: agent`：`completed`，文件存在（`OK`）；stdout 带一条写本地诊断库失败的警告，是本机环境所致，与插件无关。

三家都没有把写入变成 `session/request_permission`，所以 `reject` 没有挡住任何操作：auto/agent 在各自策略内自行放行，
我们的固定回答只在它们真正上报请求时才生效。

真实会话里也验证了一次：`ask_acp` 的 `antigravity` profile 在临时目录创建 `ok.txt`，
`wait: true` 同步返回 `Created ... containing OK`。

## 真实挂起子进程（升级路径）

`sh -c 'sleep 30'` 不会应答 `initialize`，也不会因 stdin 关闭而退出。
200 ms 后取消：

- `startAcpRun` 在 `abort@201ms` 立即以 `the ACP run was cancelled before it started` 拒绝，不再等待握手请求返回。
- 收尾阶梯在 `terminate@6202ms` 升级，与 `disposeEofGraceMs: 6000` 一致，随后观测到进程退出。

## 当前 desktop profile

- 0.1.1 重新加载（`set_plugin` 关闭再开启）后返回 `application: applied`，运行中的 `ask_acp` schema 出现 `wait`，
  `profile` 枚举仍为 `opencode, codex, claude, antigravity`。
- 真实会话里的两条路径都走通了：
  - 默认后台：`ask_acp({ profile: "opencode", prompt: "…" })` 立即返回
    `Started ACP opencode as agent-1. Its answer arrives as a completion notice.`，随后收到子 agent 的完成通知，
    closing message 为 `ASYNC-OK`。
  - 同步：`ask_acp({ profile: "opencode", prompt: "…", wait: true })` 在同一次调用返回 `SYNC-OK`。

## 一次性 profile 安装

- 用 `tools/dsh-plugin-ts/prepare.mts` 构建并准备插件。
- 用 `tools/dsh-web-dev.mts prepare` 在一次性 `DSH_HOME` 中链接插件；
  `dsh plugin --profile web list` 显示 `@miorin/dsh-acp-agents@link:...`。
- `dsh --profile web --dump-config` 包含 bundle 行及默认配置。
  此次安装使用的 0.1.0 默认仅含 OpenCode。
- `tools/dsh-web-dev.mts serve` 在 `127.0.0.1:47892` 启动成功。
- 用 `tools/dsh-web-drive/cli.mts` 打开 Plugins 页面，能看到 **ACP agent profiles** 与 `Installed`；
  详情页显示版本、包名、`Running` 状态与 `docs/DETAIL.md` 的短文；页面 `consoleErrors`、
  `exceptions`、`logErrors` 均为空。
- 详情页的 Components 显示 `1 total · 1 running`，说明 Host 半已实际加载，而不只是链接进 profile。

## 未验证

- 后台委派的取消：`wait` 路径覆盖了取消，后台路径只在夹具里验证过超时信号，未在真实会话中取消过。
- 停用插件后的 UI 清理：provider/tool 依赖 Cordis effect 作用域，夹具覆盖了注册形状，但未在真实插件页执行停用。
- Claude Code 与 Antigravity 适配器本轮没有用新构建重跑；改用 Codex 与 OpenCode 代表两条路径。
- Gemini CLI 原生 ACP（`gemini --acp`）未安装，未测试。
- `permission: allow`、Windows 进程树、长时间任务与超时边界。
- 不同厂商 CLI 在真实触发 `session/request_permission` 时对 `reject_once` / `reject_always` 与 `cancelled`
  的语义差异尚未逐一实测（此前四家默认配置下均未上报权限请求）。
- 多会话协议行为未实现也未验证：本插件坚持一次性单进程单会话，仅按 `sessionId` 过滤 `session/update`。
- 各厂商真实多步工具调用流中 `agent_message_chunk.messageId` 的实际发射方式尚未逐一实测。
- Codex 的 `agent-full-access` 模式未启用；它等于关掉 Codex 自己的沙箱。
- ACP 的 `session/set_mode` 未实现：三家都把模式放在 `configOptions` 里，若将来某个适配器只提供 `modes` 字段，
  需要另加一条调用。
