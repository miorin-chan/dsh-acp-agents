# 实现与验证

验证日 2026-11-28（America/Detroit）。
DSH 桌面版 `0.2.2-rc.5`；OpenCode 2.3.2。

## 夹具测试

`npm run check` 通过：

- `node --test` 共 16 个测试，覆盖 profile 校验、默认值、重复 id、未知字段、模型/effort 选择、缺失或不匹配的模型、
  权限拒绝、取消、协议版本不符，以及 Host 注册与空配置的惰性行为。
- `tsc` 类型检查通过；`scripts/build.mjs --check` 确认 `index.js` 与 `lib/` 与源码一致；
  `sync-types --check` 确认类型依赖钉在 DSH `0.2.2-rc.5` / Cordis `4.1.0`。
- 测试使用进程内 fake ACP agent（`test/fake-agent.mts`），不启动真实子进程。

## 真实 OpenCode

用构建后的 `lib/acp.js` 直接驱动 `opencode acp`，临时 `HOME`、空临时工作目录，
请求模型 `opencode/deepseek-v4.1-flash-free`，prompt 要求只回复 `OK`：

- 结果：`{"output":[{"type":"text","text":"OK"}],"stopReason":"completed"}`。
- 走通的路径：
  `initialize` → `session/new` → `session/set_config_option`（model）→ `session/prompt` → 流式 `agent_message_chunk`。
- 没有诊断输出；dispose 后进程退出，未留下子进程。

这次实测验证的是 provider 的 ACP 客户端，不是 DSH 会话里的工具调用。

## 一次性 profile 安装

- 用 `tools/dsh-plugin-ts/prepare.mts` 构建并准备插件。
- 用 `tools/dsh-web-dev.mts prepare` 在一次性 `DSH_HOME` 中链接插件；
  `dsh plugin --profile web list` 显示 `@miorin/dsh-acp-agents@link:...`。
- `dsh --profile web --dump-config` 包含 bundle 行及默认 OpenCode profile。
- `tools/dsh-web-dev.mts serve` 在 `127.0.0.1:47892` 启动成功。
- 用 `tools/dsh-web-drive/cli.mts` 打开 Plugins 页面，能看到 **ACP agent profiles** 与 `Installed`；
  打开详情页显示版本 `0.1.0`、包名 `@miorin/dsh-acp-agents`、`Running` 状态、源码链接与 `docs/DETAIL.md` 的短文；
  页面 `consoleErrors`、`exceptions`、`logErrors` 均为空。
- 详情页的 Components 显示 `1 total · 1 running`，说明 Host 半已实际加载，而不只是链接进 profile。

## 未验证

- 在一次性的 DSH 会话中让模型实际调用 `ask_acp`：该 profile 没有模型凭证，无法产生父会话模型请求。
- 停用插件后的 UI 清理：provider/tool 依赖 Cordis effect 作用域，夹具覆盖了注册形状，但未在真实插件页执行停用。
- Codex、Claude、Gemini 等适配器的真实模型/effort 选项与登录流程。
- `permission: allow`、Windows 进程树、长时间任务与超时边界。
