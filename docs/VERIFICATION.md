# 实现与验证

验证日 2026-11-28（America/Detroit）。
DSH 桌面版 `0.2.2-rc.5`；OpenCode 2.3.2。

## 夹具测试

`npm run check` 通过：

- `node --test` 共 32 个测试，覆盖 profile 校验、默认值、重复 id、未知字段、已移除的 `rootOnly`、
  `maxDepth` 与收尾宽限的校验、模型/effort 选择、缺失或不匹配的模型、权限拒绝、取消、本轮之后的 `session/cancel`、
  协议版本不符、挂起的握手、Host 注册与空配置的惰性行为。
- 新增的会话选项用例覆盖：按 id 应用 `mode`、agent 没有广告该 id 时报错并列出可用 id。
- 新增的工具用例覆盖：默认后台启动（`delivery: parent`、不等待、不 dispose）、`wait: true` 同步返回、
  失败结果带诊断与部分文本、启动失败信息、深度上限拒绝，以及真实的委派深度读取。
- 收尾阶梯用例：协作退出的子进程只记录 `eof`，忽略 stdin 的子进程记录 `eof` 后升级为 `terminate`；
  被取消的 run 在子进程退出前就算出 `aborted`。
- `tsc` 类型检查通过；`scripts/build.mjs --check` 确认 `index.js` 与 `lib/` 与源码一致；
  `sync-types --check` 确认类型依赖钉在 DSH `0.2.2-rc.5` / Cordis `4.1.0`。
- 测试使用进程内 fake ACP agent（`test/fake-agent.mts`），不启动真实子进程。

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
- `dsh --profile web --dump-config` 包含 bundle 行及默认 OpenCode profile。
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
- Codex 的 `agent-full-access` 模式未启用；它等于关掉 Codex 自己的沙箱。
- ACP 的 `session/set_mode` 未实现：三家都把模式放在 `configOptions` 里，若将来某个适配器只提供 `modes` 字段，
  需要另加一条调用。
