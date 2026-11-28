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

## 真实适配器

用同一个编译后的 `startAcpRun`，在空临时工作目录中各跑一次简短 prompt，并显式传 `model` 与 `effort`：

| profile | 适配器版本 | 选择的 model / effort | 结果 |
| --- | --- | --- | --- |
| Codex | `@agentclientprotocol/codex-acp` 2.12.1 | `gpt-6.2-sol` / `low` | `OK`，`completed` |
| Claude Code | `@agentclientprotocol/claude-agent-acp` 0.113.0 | `haiku` / `low` | `OK`，`completed` |
| Antigravity | `agy` 1.5.14（Antigravity ACP Server） | `gemini-3.8-flash` / `low` | `OK`，`completed` |

三个适配器都在 `session/new` 返回了 `category: "model"` 与 `category: "thought_level"` 的配置项，
客户端通过 `session/set_config_option` 设置了请求的值。
prompt 没有触发工具权限请求。

## 当前 desktop profile

- `plugin_manager install_bundle` 安装 `plugins/dsh-acp-agents`，返回 `application: applied`。
- 运行中的工具 schema 已出现 `ask_acp`，`profile` 枚举为 `opencode, codex, claude, antigravity`。
- 插件页与详情页验证见下一节（一次性 profile）；当前 profile 的页面未重复截图。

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

- 在当前 desktop profile 的一次真实会话中，让父模型实际调用 `ask_acp`；目前验证到工具 schema 已注册、
  适配器可独立完成 prompt，但没有跑过“父模型 → 工具 → 子 agent”的完整链路。
- 停用插件后的 UI 清理：provider/tool 依赖 Cordis effect 作用域，夹具覆盖了注册形状，但未在真实插件页执行停用。
- Gemini CLI 原生 ACP（`gemini --acp`）未安装，未测试；Antigravity 使用的是 Gemini 模型，但不是 Gemini CLI。
- `permission: allow`、Windows 进程树、长时间任务与超时边界。
