# ACP 外部 agent

[English](README.md)

新增一个 `ask_acp` 工具，把独立任务委派给外部 [ACP](https://agentclientprotocol.com) agent。
工具按配置选择 profile；当目标 agent 暴露 ACP 会话配置项时，还可以在调用时选择模型与推理档位。

DSH 已有官方的一次性 ACP 子代理后端 `@deepseek-ai/dsh-subagent-acp`。
本插件保留一次性执行模型，补上官方后端刻意省略的三件事：一个工具覆盖多个厂商、
通过 `session/set_config_option` 在运行时选模型，以及 profile 级的模型与 effort 默认值。

## 依赖

- DSH `0.2.2-rc.5`。
- 至少一个已安装并登录的 ACP agent，例如 `opencode acp`、
  `npx -y @agentclientprotocol/codex-acp` 或 `npx -y @agentclientprotocol/claude-agent-acp`。

子 agent 以当前用户身份运行，本插件不为它提供沙箱，DSH 的权限预设也不会约束它。

## 安装

在源码目录运行：

```sh
pnpm install --frozen-lockfile
```

然后在 **插件 → 添加插件** 中选择本目录，或把目录交给 `plugin_manager` 的 `install_bundle`。
插件显示为 **ACP 外部 agent**；在插件列表中停用后，工具与所有 provider 一起移除。

插件默认带四个 profile：OpenCode、Codex、Claude Code、Antigravity。
没有安装对应 CLI 时删除那一项：

```yaml
profiles:
  - id: opencode
    label: OpenCode
    command: opencode
    args: [acp]
    permission: reject
    model: opencode/deepseek-v4.1-flash-free
  - id: codex
    label: Codex
    command: npx
    args: ['-y', '@agentclientprotocol/codex-acp']
    permission: reject
  - id: claude
    label: Claude Code
    command: npx
    args: ['-y', '@agentclientprotocol/claude-agent-acp']
    permission: reject
  - id: antigravity
    label: Antigravity
    command: agy
    args: [acp]
    permission: reject
```

`permission: reject` 是安全默认值。
要让某个 agent 改文件或跑命令而不逐次询问，把该 profile 改为 `allow`；此时子进程拥有当前用户的完整权限。

## 配置 profile

在 profile 的 `cordis.patch.yml` 中加一条按 id 覆盖的配置，或在安装前编辑 bundle 行：

```yaml
- id: dsh-acp-agents
  name: '@miorin/dsh-acp-agents'
  config:
    toolName: ask_acp
    profiles:
      - id: opencode
        label: OpenCode
        command: opencode
        args: [acp]
        permission: reject
        model: opencode/deepseek-v4.1-flash-free
      - id: codex
        label: Codex
        command: npx
        args: ['-y', '@agentclientprotocol/codex-acp']
        permission: reject
        effort: high
      - id: claude
        label: Claude Code
        command: npx
        args: ['-y', '@agentclientprotocol/claude-agent-acp']
        permission: reject
      - id: antigravity
        label: Antigravity
        command: agy
        args: [acp]
        permission: reject
```

| 字段 | 含义 |
| --- | --- |
| `id` | 工具枚举值与 provider 后缀；小写字母、数字、连字符。 |
| `command`、`args`、`env` | 子进程的精确启动方式；`env` 叠加在已清洗的父进程环境上。 |
| `permission` | `reject`（默认）用 `cancelled` 回答所有 `session/request_permission`；`allow` 选择第一个 `allow_once`/`allow_always` 选项。 |
| `model`、`effort` | 在 agent 暴露 ACP 会话配置项时应用的默认值。 |
| `modelConfigId`、`effortConfigId` | 自动按 category/id 发现不适用时，显式指定的配置项 id。 |
| `timeoutMs` | 每个 profile 的取消预算。 |

插件级字段：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `toolName` | `ask_acp` | 模型可见的工具名。 |
| `rootOnly` | `true` | 只对根会话显示该工具，子代理不可见。 |
| `timeoutMs` | 15 分钟 | 默认取消预算。 |
| `maxOutputChars` | 100000 | 返回给父会话的最终文本上限。 |

## 使用

父会话模型调用一个工具：

```text
ask_acp({
  profile: "codex",
  model: "gpt-5.4",
  effort: "high",
  prompt: "Review this module for race conditions.",
  cwd: "."
})
```

`model` 与 `effort` 在 `session/new` 之后应用：先找到 agent 广告的配置项，再调用 `session/set_config_option`。
如果 agent 没有广告对应选项，任务会在 prompt 之前失败，并列出可用值，而不是静默使用默认值。

## 限制

- **一次性。** 子 agent 不能续接；每次调用都会启动新的进程与会话。
- **只拿最终文本。** 工具调用、计划、思考和 usage 留在子 agent 自己的会话里；父会话只收到最终 assistant 文本。
- **没有人工审批。** `permission: reject` 可能让需要改文件或跑命令的任务失败；`permission: allow` 会批准所有请求。
  两者都不是沙箱。
- **不进全局模型选择器。** profile 与模型出现在这个工具里，不出现在 DSH 的模型选择器里；ACP agent 不是 LLM 路由。
- **厂商选项不统一。** 只有 agent 暴露 ACP 配置项时才能选模型与 effort；否则要在厂商自己的命令、参数、
  环境变量或配置文件里固定。
- **DSH 不统计成本。** 父会话不计量子 agent 的 token；费用由子 agent 的订阅或 API key 承担。

[项目文档](docs/README.md)
